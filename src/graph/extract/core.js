/**
 * Shared depth-tier extraction engine (`extractFile`), grammar warmup,
 * call-site line tracking, and chained-call / generic-arg unwinding.
 */
import { Definitions, collectTypes } from "../types/collect.js";
import { TYPE_LANGUAGES } from "../types/languages.js";
import { basename } from "node:path";
import { contentHash, mintId } from "../../util/id.js";
import { extractLeadingSummary } from "./ast.js";
import { collectBindings, resolveRecvFactory, resolveRecvType } from "./bindings.js";
import { collectShadowedLocals, sameSyntaxNode } from "./shadow.js";
import { MAX_AST_DEPTH, MAX_MEMBER_CHAIN_DEPTH } from "./lang-helpers.js";
import { isNodeExported } from "./visibility.js";
import { DEPTH_EXTENSIONS as EXTENSIONS, languageOf } from "../languages.js";
import { loadWasmLanguage, parsePlain } from "../generic.js";
import { formatParseTimeoutWarning } from "../parse-timeout.js";

const EMPTY_SET = new Set();
const DEPTH_GRAMMARS = new Map();
const HEADER_STOP_TYPES = new Set([
    "=", "{", "type_initializer", "computed_getter", "willset_didset_block", "property_delegate", "getter", "setter",
]);
const JSX_TAG_TYPES = new Set(["jsx_opening_element", "jsx_self_closing_element", "jsx_closing_element"]);
const DECL_NAME_PARENT_TYPES = new Set([
    "export_specifier", "import_specifier", "namespace_export", "shorthand_property_identifier_pattern",
]);

export const DEF_KIND = Object.freeze({
    FUNCTION: "function",
    METHOD: "method",
    FIELD: "field",
    CLASS: "class",
    STRUCT: "struct",
});

export async function warmDepthGrammars(langs = EXTENSIONS.map((e) => e.grammar)) {
    const need = [...new Set(langs)].filter((lang) => lang && !DEPTH_GRAMMARS.has(lang));
    if (!need.length) return;
    await Promise.all(need.map(async (lang) => {
        const language = await loadWasmLanguage(lang);
        if (language) DEPTH_GRAMMARS.set(lang, language);
    }));
}

export const astLine = (node) => (node?.startPosition ? node.startPosition.row + 1 : undefined);

export function withSite(edge, nodeOrLine) {
    const line = typeof nodeOrLine === "number" ? nodeOrLine : astLine(nodeOrLine);
    if (typeof line === "number" && Number.isFinite(line) && line > 0) {
        edge.line = line;
        edge.sites = [line];
    }
    return edge;
}

export function firstParenLineEnd(source, node) {
    const paren = source.indexOf("(", node.startIndex);
    if (paren < 0 || paren >= node.endIndex) return node.endIndex;
    const nl = source.indexOf("\n", paren);
    return nl >= 0 && nl < node.endIndex ? nl : node.endIndex;
}

export function headerEndBeforeAssignOrBrace(node) {
    for (const c of node.children ?? []) {
        if (HEADER_STOP_TYPES.has(c.type)) return c.startIndex;
    }
    return node.endIndex;
}

function stripLeadingDecorators(raw) {
    let i = 0;
    const n = raw.length;
    while (i < n) {
        while (i < n && /\s/.test(raw[i])) i++;
        if (i >= n || raw[i] !== "@" || /^@interface\b/.test(raw.slice(i))) break;
        const m = /^@[A-Za-z_][\w.]*/.exec(raw.slice(i));
        if (!m) break;
        i += m[0].length;
        let ws = i;
        while (ws < n && (raw[ws] === " " || raw[ws] === "\t")) ws++;
        if (ws < n && raw[ws] === "(") {
            let depth = 1;
            let quote = null;
            for (i = ws + 1; i < n && depth > 0; i++) {
                const ch = raw[i];
                if (quote) {
                    if (ch === "\\" && i + 1 < n) { i++; continue; }
                    if (ch === quote) quote = null;
                } else if (ch === '"' || ch === "'" || ch === "`") {
                    quote = ch;
                } else if (ch === "(") depth++;
                else if (ch === ")") depth--;
            }
        }
    }
    return raw.slice(i);
}

export function clean(raw) {
    const sig = stripLeadingDecorators(raw).replace(/\s+/g, " ").trim().replace(/(=>|[{:=])\s*$/, "").trim();
    if (!sig) return null;
    return sig.length > 240 ? `${sig.slice(0, 239)}…` : sig;
}

export function scopedLookup(map, scope, name) {
    if (!map || !name) return undefined;
    for (let i = scope.length; i >= 0; i--) {
        const hit = map.get(`${scope.slice(0, i).join(".")}|${name}`);
        if (hit !== undefined) return hit;
    }
    return undefined;
}

export function resolveReceiverType(receiver, ctx, spec) {
    if (!receiver) return undefined;
    const bound = resolveRecvType(receiver, ctx);
    if (bound) return bound;
    if (ctx.extraVarTypes) {
        const direct = scopedLookup(ctx.extraVarTypes, ctx.scope, receiver);
        if (direct) return direct;
        if (receiver.includes(".")) {
            const parts = receiver.split(".");
            let cur = scopedLookup(ctx.extraVarTypes, ctx.scope, parts[0]);
            for (let i = 1; i < parts.length && cur; i++) {
                cur = ctx.extraVarTypes.get(`|${cur}.${parts[i]}`) ?? ctx.bindings?.lookup([], `${cur}.${parts[i]}`);
            }
            if (cur) return cur;
        }
    }
    return spec?.resolveStaticReceiver?.(receiver, ctx);
}

export function resolveReceiverTypeArgs(receiver, ctx) {
    if (!receiver || !ctx.varTypeArgs) return undefined;
    const direct = scopedLookup(ctx.varTypeArgs, ctx.scope, receiver);
    if (direct?.length) return direct;
    if (receiver.startsWith("this.") || receiver.startsWith("self.")) {
        const alt = receiver.startsWith("this.") ? receiver.replace(/^this\./, "self.") : receiver.replace(/^self\./, "this.");
        const altHit = scopedLookup(ctx.varTypeArgs, ctx.scope, alt);
        if (altHit?.length) return altHit;
    }
    return undefined;
}

export function resolveCallFactoryMeta(recvFactory, ctx) {
    if (!recvFactory) return {};
    if (!recvFactory.viaMember) {
        const fImp = ctx.importedSymbols.get(recvFactory.callee);
        return {
            factoryName: fImp ? (fImp.isDefault ? recvFactory.callee : fImp.name) : recvFactory.callee,
            factorySpec: fImp?.specifier,
            factoryIsDefault: Boolean(fImp?.isDefault),
        };
    }
    const fNs = recvFactory.receiver ? ctx.importedSymbols.get(recvFactory.receiver) : undefined;
    return {
        factoryName: recvFactory.callee,
        factorySpec: fNs?.specifier,
        factoryOwner: !fNs && recvFactory.receiver ? recvFactory.receiver : undefined,
    };
}

export function resolveCallNamespaceMeta(callee, recvType, ctx, spec = null) {
    if (!callee.viaMember || recvType || !callee.receiver) return {};
    let nsImported = ctx.importedSymbols.get(callee.receiver);
    let subModule;
    if (!nsImported && callee.receiver.includes(".")) {
        const dot = callee.receiver.indexOf(".");
        const root = callee.receiver.slice(0, dot);
        if (root !== "self" && root !== "this") {
            nsImported = ctx.importedSymbols.get(root);
            if (nsImported) subModule = callee.receiver.slice(dot + 1);
        }
    }
    let nsSpec = nsImported?.specifier;
    let nsFallbackSpec;
    if (nsImported && spec?.resolveNamespaceMeta) {
        const override = spec.resolveNamespaceMeta(nsImported, ctx);
        if (override?.nsSpec !== undefined) nsSpec = override.nsSpec;
        if (override?.nsFallbackSpec !== undefined) nsFallbackSpec = override.nsFallbackSpec;
    }
    return { nsImported, nsSpec, nsFallbackSpec, subModule };
}

export function buildRecvChainFromExpr(exprNode, ctx, spec) {
    if (!exprNode || !spec?.unwrapChainExpr) return null;
    const steps = [];
    let cur = exprNode;
    let rootCall = null;
    for (let depth = 0; depth < 8 && cur; depth++) {
        const ctor = spec.unwrapCtorExpr?.(cur, ctx);
        if (ctor) return { recvType: ctor.typeName, ...(ctor.typeArgs?.length ? { typeArgs: ctor.typeArgs } : {}), chain: steps };
        const step = spec.unwrapChainExpr(cur, ctx);
        if (!step) break;
        if (!step.viaMember) { rootCall = step; break; }
        steps.unshift(step.name);
        cur = step.receiverExpr;
    }
    if (rootCall) {
        const fImp = ctx.importedSymbols.get(rootCall.name);
        const intraRet = !fImp ? ctx.extraReturnTypes?.get(rootCall.name) : undefined;
        const typeArgs = rootCall.typeArgs?.length ? { typeArgs: rootCall.typeArgs } : {};
        if (intraRet) return { recvType: intraRet, ...typeArgs, chain: steps };
        return {
            factoryName: fImp ? (fImp.isDefault ? rootCall.name : fImp.name) : rootCall.name,
            ...(fImp?.specifier ? { factorySpecifier: fImp.specifier } : {}),
            ...(fImp?.isDefault ? { factoryIsDefault: true } : {}),
            ...typeArgs,
            chain: steps,
        };
    }
    const rootName = cur ? spec.receiverExprName?.(cur, ctx) : null;
    if (!rootName || !steps.length) return null;
    const nsImp = ctx.importedSymbols.get(rootName);
    if (nsImp?.specifier && (nsImp.isNamespace || nsImp.isDefault)) {
        return { factoryName: steps.shift(), factorySpecifier: nsImp.specifier, chain: steps };
    }
    const recvType = resolveReceiverType(rootName, ctx, spec);
    if (recvType) {
        const typeArgs = resolveReceiverTypeArgs(rootName, ctx);
        const defImp = ctx.importedSymbols.get(recvType);
        return {
            recvType,
            ...(defImp?.isDefault ? { recvSpecifier: defImp.specifier, recvIsDefault: true } : {}),
            ...(typeArgs?.length ? { typeArgs } : {}),
            chain: steps,
        };
    }
    const varChain = scopedLookup(ctx.varRecvChains, ctx.scope, rootName);
    return varChain ? { ...varChain, chain: [...(varChain.chain ?? []), ...steps] } : null;
}

function emitExtractedCallEdge(node, ctx, edges, spec) {
    let callee = spec.calleeName(node, ctx);
    if (!callee || (!callee.viaMember && ctx.nonCallableShadows?.has(callee.name))) return;
    let recvType = callee.viaMember && !callee.recvChain ? resolveReceiverType(callee.receiver, ctx, spec) : undefined;
    let recvChain = callee.recvChain;
    if (callee.viaMember && !recvType && !recvChain && callee.receiver && ctx.varRecvChains) {
        recvChain = scopedLookup(ctx.varRecvChains, ctx.scope, callee.receiver) ?? recvChain;
    }
    if (spec.adjustUntypedCallee) callee = spec.adjustUntypedCallee(callee, recvType, recvChain);
    if (recvChain && !recvChain.chain?.length && recvChain.recvType && !recvType) {
        recvType = recvChain.recvType;
        if (recvChain.typeArgs?.length && !callee.recvTypeArgs) callee = { ...callee, recvTypeArgs: recvChain.typeArgs };
        recvChain = undefined;
    }
    const c = recvChain !== callee.recvChain ? { ...callee, recvChain } : callee;
    const flatFactory = c.recvChain && !c.recvChain.chain?.length && c.recvChain.factoryName ? c.recvChain : null;
    const factoryMeta = flatFactory
        ? { factoryName: flatFactory.factoryName, factorySpec: flatFactory.factorySpecifier, factoryOwner: flatFactory.factoryOwner, factoryIsDefault: flatFactory.factoryIsDefault }
        : resolveCallFactoryMeta((!recvType || ctx.lang === "go") && c.viaMember && !c.recvChain ? resolveRecvFactory(c.receiver, ctx) : undefined, ctx);
    const effectiveRecvChain = flatFactory ? undefined : c.recvChain;
    const imported = !c.viaMember ? ctx.importedSymbols.get(c.name) : undefined;
    const recvDefaultImp = recvType ? ctx.importedSymbols.get(recvType) : undefined;
    const { nsImported, nsSpec, nsFallbackSpec, subModule } = resolveCallNamespaceMeta(c, recvType, ctx, spec);
    const recvTypeArgs = c.recvTypeArgs ?? flatFactory?.typeArgs ?? (recvType && c.receiver ? resolveReceiverTypeArgs(c.receiver, ctx) : undefined);
    const effectiveSpec = imported?.specifier ?? imported?.fallbackSpecifier ?? nsSpec;
    const effectiveFallbackSpec = imported?.fallbackSpecifier ?? nsFallbackSpec;
    const argCount = spec.argCount?.(node);
    const callEdge = withSite({
        source: ctx.parentId,
        relation: "calls",
        name: imported ? (imported.isDefault ? c.name : imported.name) : c.name,
        viaMember: c.viaMember,
        file: ctx.rel,
        ...(c.kinds ? { kinds: c.kinds } : {}),
        ...(effectiveSpec ? { specifier: effectiveSpec } : {}),
        ...(effectiveFallbackSpec ? { fallbackSpecifier: effectiveFallbackSpec } : {}),
        ...(subModule ? { subModule } : {}),
        ...(!c.viaMember && ctx.shadowedNames?.has(c.name) ? { sameFileOnly: true } : {}),
        ...(imported?.isDefault ? { isDefault: true } : {}),
        ...(recvDefaultImp?.isDefault ? { recvSpecifier: recvDefaultImp.specifier, recvIsDefault: true } : {}),
        ...(recvTypeArgs?.length ? { recvTypeArgs } : {}),
        ...(effectiveRecvChain ? { recvChain: effectiveRecvChain } : {}),
        ...(c.isSuper ? { isSuper: true } : {}),
        ...(factoryMeta.factoryName ? { factoryName: factoryMeta.factoryName } : {}),
        ...(factoryMeta.factorySpec ? { factorySpecifier: factoryMeta.factorySpec } : {}),
        ...(factoryMeta.factoryOwner ? { factoryOwner: factoryMeta.factoryOwner } : {}),
        ...(factoryMeta.factoryIsDefault ? { factoryIsDefault: true } : {}),
        ...(imported?.typeOnly || nsImported?.typeOnly ? { typeOnly: true } : {}),
        ...(argCount !== undefined ? { argCount } : {}),
    }, c.siteNode ?? node);
    if (spec.isImplicitSelfCall?.(c, ctx)) {
        edges.push({ ...callEdge, viaMember: true, recvType: ctx.enclosingClass, implicitSelf: true });
        return;
    }
    edges.push(recvType ? { ...callEdge, recvType } : callEdge);
}

function deriveChildShadows(node, desc, ctx, spec) {
    if (desc.kind !== DEF_KIND.FUNCTION && desc.kind !== DEF_KIND.METHOD) {
        return { importedSymbols: ctx.importedSymbols, shadowedNames: ctx.shadowedNames, nonCallableShadows: ctx.nonCallableShadows };
    }
    const { shadowed, nonCallableShadowed } = collectShadowedLocals(node, ctx.lang, spec.isRequireDeclarator);
    const shadowedNames = shadowed.size > 0 ? new Set([...ctx.shadowedNames, ...shadowed]) : ctx.shadowedNames;
    let nonCallableShadows = ctx.nonCallableShadows;
    if (nonCallableShadowed.size > 0 || ctx.nonCallableShadows.has(desc.name)) {
        nonCallableShadows = new Set(ctx.nonCallableShadows);
        nonCallableShadows.delete(desc.name);
        for (const s of nonCallableShadowed) nonCallableShadows.add(s);
    }
    const importedSymbols = shadowed.size > 0 && ctx.importedSymbols.size > 0 && [...shadowed].some((s) => ctx.importedSymbols.has(s))
        ? new Map([...ctx.importedSymbols].filter(([local]) => !shadowed.has(local)))
        : ctx.importedSymbols;
    return { importedSymbols, shadowedNames, nonCallableShadows };
}

export function emitExtractedDefNode(node, desc, ctx, out, edges, minted, spec, preWalkHook = null) {
    const idPart = desc.idName ?? desc.name;
    const id = mintId(`${ctx.rel}#${[...ctx.scope, idPart].join(".")}`, minted);
    const owner = (desc.kind === DEF_KIND.METHOD || desc.kind === DEF_KIND.FIELD)
        ? (desc.owner ?? ctx.enclosingClass ?? undefined)
        : undefined;
    const nodeText = desc.hashNode.text;
    const isDefaultExp = Boolean(desc.isDefaultExport || spec.isDefaultExportNode?.(node));
    const nodeExtras = spec.collectNodeExtras?.(node, desc, ctx) ?? {};
    const returnType = nodeExtras.returnType ?? ctx.bindings?.getNodeReturnType?.(node);
    const exported = typeof desc.exported === "boolean" ? desc.exported : (isDefaultExp || isNodeExported(node, desc.name, ctx));

    out.push({
        id,
        name: desc.name,
        kind: desc.kind,
        path: ctx.rel,
        span: `L${desc.hashNode.startPosition.row + 1}-L${desc.hashNode.endPosition.row + 1}`,
        signature: clean(ctx.source.slice(desc.hashNode.startIndex, desc.headerEnd)),
        exported,
        origin: "ast",
        body_hash: contentHash(nodeText),
        summary_state: "pending",
        summary: extractLeadingSummary(ctx.lines, desc.hashNode.startPosition.row, spec.docstringText?.(node, nodeText) ?? "", ctx.lang),
        crux: null,
        ...(owner !== undefined ? { owner } : {}),
        ...(desc.arity !== undefined ? { arity: desc.arity } : {}),
        ...(desc.variadic ? { variadic: true } : {}),
        ...(isDefaultExp ? { defaultExport: true } : {}),
        ...(returnType ? { returnType } : {}),
        ...(nodeExtras.typeParams?.length ? { typeParams: nodeExtras.typeParams } : {}),
        ...(nodeExtras.companionName ? { companionName: nodeExtras.companionName } : {}),
    });
    edges.push(withSite({ source: ctx.parentId, relation: "contains", targetId: id, file: ctx.rel }, desc.hashNode));
    ctx.definitions?.add(id, node, desc.nameNode ?? node.childForFieldName("name"));
    if (spec.isTypeDecl?.(desc.kind) && spec.extractHeritage) edges.push(...spec.extractHeritage(node, id, ctx));
    if (spec.extractDefEdges) edges.push(...spec.extractDefEdges(node, id, ctx));
    preWalkHook?.(id);

    const childCtx = {
        ...ctx,
        scope: [...ctx.scope, idPart],
        enclosingKind: desc.kind,
        parentId: id,
        enclosingClass: spec.isTypeDecl?.(desc.kind) ? desc.name : (desc.owner ?? ctx.enclosingClass),
        goReceiverVar: spec.receiverVarFor?.(node) ?? ctx.goReceiverVar,
        ...(ctx.definitions ? null : deriveChildShadows(node, desc, ctx, spec)),
        rSuperClass: (desc.kind === DEF_KIND.CLASS || desc.kind === DEF_KIND.STRUCT)
            ? (spec.firstClassSuperName?.(node, ctx) ?? ctx.rSuperClass)
            : ctx.rSuperClass,
        ...(spec.deriveChildCtx?.(node, desc, ctx) ?? {}),
    };
    walkNamedChildren(node.namedChildren, childCtx, out, edges, minted, spec);
    spec.postWalkDefNode?.(node, desc, id, childCtx, out, edges, minted);
    return id;
}

function isDirectCallee(node, callTypes) {
    const parent = node.parent;
    if (!parent || !callTypes.has(parent.type)) return false;
    return sameSyntaxNode(parent.childForFieldName("function"), node) || sameSyntaxNode(parent.childForFieldName("name"), node);
}

function isDeclarationName(node) {
    const parent = node.parent;
    const pt = parent?.type;
    if (JSX_TAG_TYPES.has(pt)) return false;
    if (DECL_NAME_PARENT_TYPES.has(pt)) return true;
    if (pt === "pair_pattern" && sameSyntaxNode(parent.childForFieldName("value"), node)) return true;
    if (pt === "object_assignment_pattern" && sameSyntaxNode(parent.childForFieldName("left"), node)) return true;
    return sameSyntaxNode(parent?.childForFieldName("name"), node);
}

function emitImportedIdentifierRefEdge(node, callTypes, ctx, edges) {
    const nameText = node.text;
    const imported = ctx.importedSymbols.get(nameText);
    const isSameFile = Boolean(!imported && ctx.sameFileCallables?.has(nameText) && !ctx.shadowedNames?.has(nameText));
    if ((!imported || imported.isNamespace) && !isSameFile) return;
    if (isDirectCallee(node, callTypes) || isDeclarationName(node)) return;
    if (imported && !imported.isNamespace) {
        edges.push(withSite({
            source: ctx.parentId,
            relation: "references",
            name: imported.isDefault ? nameText : imported.name,
            specifier: imported.specifier,
            ...(imported.fallbackSpecifier ? { fallbackSpecifier: imported.fallbackSpecifier } : {}),
            file: ctx.rel,
            ...(imported.isDefault ? { isDefault: true } : {}),
            ...(imported.typeOnly ? { typeOnly: true } : {}),
        }, node));
        return;
    }
    edges.push(withSite({ source: ctx.parentId, relation: "references", name: nameText, sameFileOnly: true, file: ctx.rel }, node));
}

function walk(node, ctx, out, edges, minted, spec, depth = 0) {
    if (!node || depth > MAX_AST_DEPTH) return;
    const t = node.type;
    if (!ctx.definitions && t === "identifier" && node.namedChildCount === 0 && !spec.callTypes.has(t)) {
        const nameText = ctx.source.slice(node.startIndex, node.endIndex);
        const imported = ctx.importedSymbols.get(nameText);
        if ((imported && !imported.isNamespace) || (!imported && ctx.sameFileCallables?.has(nameText) && !ctx.shadowedNames?.has(nameText))) {
            emitImportedIdentifierRefEdge(node, spec.callTypes, ctx, edges);
        }
        return;
    }
    if (spec.handleCustomWalk?.(node, ctx, out, edges, minted)) return;
    const desc = spec.describe(node, ctx);
    if (desc) { emitExtractedDefNode(node, desc, ctx, out, edges, minted, spec); return; }
    if (spec.isImport?.(node)) { spec.emitImportEdges(node, ctx, edges); return; }
    if (!spec.emitSpecialStatementEdges?.(node, ctx, edges)) {
        if (spec.callTypes.has(t)) {
            spec.onCallNode?.(node, ctx, edges);
            if (!ctx.definitions) emitExtractedCallEdge(node, ctx, edges, spec);
        } else if (ctx.definitions) {
            // `collectTypes` records the uses.
        } else if (t === "identifier") {
            emitImportedIdentifierRefEdge(node, spec.callTypes, ctx, edges);
        } else if (!(t === "member_expression" && ctx._canSkipMemberRef && !ctx.enclosingClass)) {
            spec.emitMemberRefEdge?.(node, ctx, edges);
        }
    }
    const count = node.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) walk(node.namedChild(i), ctx, out, edges, minted, spec, depth + 1);
}

function walkNamedChildren(children, ctx, out, edges, minted, spec) {
    if (spec.walkNamedChildren) {
        spec.walkNamedChildren(children, ctx, out, edges, minted, ctx.walkFn);
        return;
    }
    for (const child of children) walk(child, ctx, out, edges, minted, spec);
}

function makeFileNode(rel, source, endLine, opts) {
    return {
        id: rel,
        name: basename(rel),
        kind: "file",
        path: rel,
        span: `L1-L${endLine}`,
        signature: null,
        exported: true,
        origin: "ast",
        body_hash: opts?.bodyHash ?? contentHash(source),
        chars: source.length,
        summary_state: "pending",
        summary: null,
        crux: null,
    };
}

/**
 * The TypeScript grammar can't tell that a type member ends when the next line starts with "<", and may give up on the
 * rest of the file. A ";" before that line says so without moving anything.
 */
function parseTypeScript(grammar, source, failure) {
    const root = parsePlain(grammar, source, failure);
    if (!root?.hasError) return root;
    const separated = source.replace(/[ \t](?=<)(?<=\n[ \t]*)/g, ";");
    const retried = separated === source ? null : parsePlain(grammar, separated);
    return retried && !retried.hasError ? retried : root;
}

export function createDepthExtractor(specsByLang) {
    return function extractFile(rel, source, lang = languageOf(rel), opts = null) {
        const grammar = DEPTH_GRAMMARS.get(lang);
        const failure = {};
        const parse = lang === "typescript" || lang === "tsx" ? parseTypeScript : parsePlain;
        const root = grammar ? parse(grammar, source, failure) : null;
        const spec = root ? specsByLang[lang] : null;
        if (!root || !spec) {
            return {
                nodes: [makeFileNode(rel, source, Math.max(1, source.split("\n").length), opts)],
                rawEdges: [],
                ...(failure.timeoutMs ? { warning: formatParseTimeoutWarning(rel, failure.timeoutMs) } : {}),
                ...(failure.error ? { warning: `${rel}: ${failure.error}` } : {}),
            };
        }
        const typeLanguage = TYPE_LANGUAGES[lang];
        const definitions = typeLanguage ? new Definitions() : null;
        const bindings = definitions ? null : collectBindings(root, lang, source);
        const importedSymbols = spec.collectImportedSymbols(root, lang, source);
        if (opts?.includeImportedSymbols instanceof Map) {
            for (const [k, v] of importedSymbols) opts.includeImportedSymbols.set(k, v);
        }
        const nodes = [makeFileNode(rel, source, root.endPosition.row + 1, opts)];
        const rawEdges = [];
        const ctx = {
            rel, source, lines: source.split("\n"), lang, kinds: spec.kinds, adapters: opts?.adapters ?? null,
            definitions, scope: [], enclosingKind: null, parentId: rel, bindings, enclosingClass: null,
            goReceiverVar: null, importedSymbols, pyAllExports: EMPTY_SET,
            shadowedNames: EMPTY_SET, nonCallableShadows: EMPTY_SET, exportedNames: new Set(), defaultExportNames: new Set(),
            rR6Access: null, rGenerics: EMPTY_SET, rSuperClass: null,
            varTypeArgs: null, extraVarTypes: null, extraReturnTypes: null, varRecvChains: null,
            sameFileCallables: null,
            walkFn: (n, c, o, e, m) => walk(n, c, o, e, m, spec),
        };
        if (spec.collectFileExtras) Object.assign(ctx, spec.collectFileExtras(root, ctx));
        let hasNsImport = false;
        for (const imp of importedSymbols.values()) {
            if (imp.isNamespace || imp.isDefault) { hasNsImport = true; break; }
        }
        ctx._canSkipMemberRef = Boolean(
            bindings && (lang === "typescript" || lang === "tsx" || lang === "javascript") &&
            !hasNsImport &&
            bindings.map.size === 0 &&
            bindings.factoryMap.size === 0 &&
            !ctx.extraVarTypes?.size &&
            !ctx.varRecvChains?.size,
        );
        spec.emitFileExtras?.(root, ctx, rawEdges);
        walkNamedChildren(root.namedChildren, ctx, nodes, rawEdges, new Set([rel]), spec);
        if (ctx.exportedNames.size > 0 || ctx.defaultExportNames.size > 0) {
            for (const n of nodes) {
                if (n.kind === "file" || n.id.slice(rel.length + 1).includes(".")) continue;
                if (ctx.exportedNames.has(n.name)) n.exported = true;
                if (ctx.defaultExportNames.has(n.name)) {
                    n.exported = true;
                    n.defaultExport = true;
                }
            }
        }
        if (definitions) rawEdges.push({ source: rel, relation: "uses", file: rel, lang, types: collectTypes(root, typeLanguage, definitions, importedSymbols) });
        return { nodes, rawEdges };
    };
}

export function extractNavigationChain(nav, selfNodeType, selfName, depth = 0) {
    if (!nav || depth > MAX_MEMBER_CHAIN_DEPTH) return undefined;
    if (nav.type === "simple_identifier") return nav.text;
    if (nav.type === selfNodeType) return selfName;
    if (nav.type === "super_expression") return "super";
    if (nav.type === "navigation_expression") {
        const head = extractNavigationChain(nav.namedChildren[0], selfNodeType, selfName, depth + 1);
        const suf = nav.namedChildren.find((c) => c.type === "navigation_suffix")?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
        return head && suf ? `${head}.${suf}` : (suf ?? head);
    }
    return undefined;
}

export function extractNavigationCalleeName(node, ctx, spec, opts) {
    let target = node.namedChildren[0];
    if (opts.unwrapWrappers) {
        while (target && (target.type === "try_expression" || target.type === "await_expression")) target = target.namedChildren[0];
    }
    if (target?.type === "simple_identifier") {
        return { name: target.text, viaMember: false, ...(/^[A-Z]/.test(target.text) ? { kinds: opts.pascalKinds } : {}), siteNode: target };
    }
    if (target?.type !== "navigation_expression") return null;
    const name = target.namedChildren.find((c) => c.type === "navigation_suffix")?.namedChildren.find((c) => c.type === "simple_identifier");
    if (!name) return null;
    const recvExpr = target.namedChildren[0];
    const receiver = extractNavigationChain(recvExpr, opts.selfNodeType, opts.selfName);
    if (receiver) {
        return { name: name.text, viaMember: true, receiver, siteNode: name, ...(receiver === "super" ? { isSuper: true } : {}) };
    }
    const recvChain = recvExpr ? buildRecvChainFromExpr(recvExpr, ctx, spec) : null;
    return { name: name.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: name };
}
