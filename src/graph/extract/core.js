/**
 * Shared depth-tier extraction engine (`extractFile`), grammar warmup,
 * call-site line tracking (`line` / `sites`), and chained-call / generic-arg unwinding.
 */
import { basename } from "node:path";
import { contentHash, fileResidual, mintId, searchBody } from "../../util/id.js";
import { extractLeadingSummary } from "./ast.js";
import { collectBindings, resolveRecvFactory, resolveRecvType } from "./bindings.js";
import { collectShadowedLocals, sameSyntaxNode } from "./shadow.js";
import { isNodeExported } from "./visibility.js";
import { DEPTH_EXTENSIONS as EXTENSIONS, languageOf } from "../languages.js";
import { loadWasmLanguage, parseWasm } from "../generic.js";
import { formatParseTimeoutWarning } from "../parse-timeout.js";

export const EMPTY_SET = new Set();
export const DEPTH_GRAMMARS = new Map();
export const DEF_KIND = Object.freeze({
    FUNCTION: "function",
    METHOD: "method",
    FIELD: "field",
    CLASS: "class",
    STRUCT: "struct",
});

/** Warm the WASM depth-tier grammars needed for the given language names. */
export async function warmDepthGrammars(langs = EXTENSIONS.map((e) => e.grammar)) {
    const need = [...new Set(langs)].filter((lang) => lang && !DEPTH_GRAMMARS.has(lang));
    if (need.length === 0)
        return;
    await Promise.all(need.map(async (lang) => {
        const language = await loadWasmLanguage(lang);
        if (language)
            DEPTH_GRAMMARS.set(lang, language);
    }));
}

/** 1-based AST start line of a syntax node. */
export function astLine(node) {
    return node?.startPosition ? node.startPosition.row + 1 : undefined;
}

/** Attach 1-based `line` and `sites: [line]` metadata onto a rawEdge. */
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
    if (paren < 0 || paren >= node.endIndex)
        return node.endIndex;
    const nl = source.indexOf("\n", paren);
    return nl >= 0 && nl < node.endIndex ? nl : node.endIndex;
}

export function headerEndBeforeAssignOrBrace(node) {
    for (const c of node.children ?? []) {
        if (
            c.type === "=" ||
            c.type === "{" ||
            c.type === "type_initializer" ||
            c.type === "computed_getter" ||
            c.type === "willset_didset_block" ||
            c.type === "property_delegate" ||
            c.type === "getter" ||
            c.type === "setter"
        ) {
            return c.startIndex;
        }
    }
    return node.endIndex;
}

function skipParenGroup(src, startIdx) {
    let i = startIdx + 1;
    let depth = 1;
    let quote = null;
    while (i < src.length && depth > 0) {
        const ch = src[i];
        if (quote) {
            if (ch === "\\" && i + 1 < src.length) {
                i += 2;
                continue;
            }
            if (ch === quote)
                quote = null;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            i++;
            continue;
        }
        if (ch === "(")
            depth++;
        else if (ch === ")")
            depth--;
        i++;
    }
    return depth === 0 ? i : src.length;
}

function stripLeadingDecorators(raw) {
    let i = 0;
    const n = raw.length;
    while (i < n) {
        while (i < n && /\s/.test(raw[i]))
            i++;
        if (i >= n || raw[i] !== "@")
            break;
        if (/^@interface\b/.test(raw.slice(i)))
            break;
        const m = /^@[A-Za-z_][\w.]*/.exec(raw.slice(i));
        if (!m)
            break;
        i += m[0].length;
        let ws = i;
        while (ws < n && (raw[ws] === " " || raw[ws] === "\t"))
            ws++;
        if (ws < n && raw[ws] === "(") {
            i = skipParenGroup(raw, ws);
        }
    }
    return raw.slice(i);
}

/** Signature = the definition header, whitespace-collapsed, trailing punctuation stripped. */
export function clean(raw) {
    const sig = stripLeadingDecorators(raw)
        .replace(/\s+/g, " ")
        .trim()
        .replace(/(=>|[{:=])\s*$/, "")
        .trim();
    if (!sig)
        return null;
    return sig.length > 240 ? `${sig.slice(0, 239)}…` : sig;
}

/** Innermost-first lookup in a scope-keyed auxiliary map (`scopePath|name`). */
export function scopedLookup(map, scope, name) {
    if (!map || !name)
        return undefined;
    for (let i = scope.length; i >= 0; i--) {
        const hit = map.get(`${scope.slice(0, i).join(".")}|${name}`);
        if (hit !== undefined)
            return hit;
    }
    return undefined;
}

/** Resolve a receiver string via `bindings.js` + language extraVarTypes / static-class rules. */
export function resolveReceiverType(receiver, ctx, spec) {
    if (!receiver)
        return undefined;
    const bound = resolveRecvType(receiver, ctx);
    if (bound)
        return bound;
    if (ctx.extraVarTypes) {
        const direct = scopedLookup(ctx.extraVarTypes, ctx.scope, receiver);
        if (direct)
            return direct;
        if (receiver.includes(".")) {
            const parts = receiver.split(".");
            let cur = scopedLookup(ctx.extraVarTypes, ctx.scope, parts[0]);
            for (let i = 1; i < parts.length && cur; i++) {
                cur = ctx.extraVarTypes.get(`|${cur}.${parts[i]}`) ??
                    ctx.bindings?.lookup([], `${cur}.${parts[i]}`);
            }
            if (cur)
                return cur;
        }
    }
    return spec?.resolveStaticReceiver?.(receiver, ctx);
}

/** Look up generic type arguments bound to `receiver` (e.g. `box` -> `["BoxTarget"]`). */
export function resolveReceiverTypeArgs(receiver, ctx) {
    if (!receiver || !ctx.varTypeArgs)
        return undefined;
    const direct = scopedLookup(ctx.varTypeArgs, ctx.scope, receiver);
    if (direct?.length)
        return direct;
    if (receiver.startsWith("this.") || receiver.startsWith("self.")) {
        const alt = receiver.startsWith("this.")
            ? receiver.replace(/^this\./, "self.")
            : receiver.replace(/^self\./, "this.");
        const altHit = scopedLookup(ctx.varTypeArgs, ctx.scope, alt);
        if (altHit?.length)
            return altHit;
    }
    return undefined;
}

export function resolveCallFactoryMeta(recvFactory, ctx) {
    if (!recvFactory)
        return {};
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
    if (!callee.viaMember || recvType || !callee.receiver)
        return {};
    let nsImported = ctx.importedSymbols.get(callee.receiver);
    let subModule;
    if (!nsImported && callee.receiver.includes(".")) {
        const dot = callee.receiver.indexOf(".");
        const root = callee.receiver.slice(0, dot);
        if (root !== "self" && root !== "this") {
            nsImported = ctx.importedSymbols.get(root);
            if (nsImported)
                subModule = callee.receiver.slice(dot + 1);
        }
    }
    let nsSpec = nsImported?.specifier;
    let nsFallbackSpec;
    if (nsImported && spec?.resolveNamespaceMeta) {
        const override = spec.resolveNamespaceMeta(nsImported, ctx);
        if (override) {
            if (override.nsSpec !== undefined)
                nsSpec = override.nsSpec;
            if (override.nsFallbackSpec !== undefined)
                nsFallbackSpec = override.nsFallbackSpec;
        }
    }
    return { nsImported, nsSpec, nsFallbackSpec, subModule };
}

/**
 * Unwind a chained receiver AST expression (e.g. `createBuilder().withPrefix("v1").build()`)
 * into a structured `{ recvType?, typeArgs?, factoryName?, factorySpecifier?, factoryOwner?,
 * factoryIsDefault?, recvSpecifier?, recvIsDefault?, chain: string[] }` descriptor.
 */
function buildRootCallChain(rootCall, steps, ctx) {
    const fImp = ctx.importedSymbols.get(rootCall.name);
    const intraRet = !fImp ? ctx.extraReturnTypes?.get(rootCall.name) : undefined;
    if (intraRet) {
        return {
            recvType: intraRet,
            ...(rootCall.typeArgs?.length ? { typeArgs: rootCall.typeArgs } : {}),
            chain: steps,
        };
    }
    return {
        factoryName: fImp ? (fImp.isDefault ? rootCall.name : fImp.name) : rootCall.name,
        ...(fImp?.specifier ? { factorySpecifier: fImp.specifier } : {}),
        ...(fImp?.isDefault ? { factoryIsDefault: true } : {}),
        ...(rootCall.typeArgs?.length ? { typeArgs: rootCall.typeArgs } : {}),
        chain: steps,
    };
}

function resolveChainRootReceiver(rootName, steps, ctx, spec) {
    const nsImp = ctx.importedSymbols.get(rootName);
    if (nsImp?.specifier && (nsImp.isNamespace || nsImp.isDefault)) {
        const factoryName = steps.shift();
        return { factoryName, factorySpecifier: nsImp.specifier, chain: steps };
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

/**
 * Unwind a chained receiver AST expression (e.g. `createBuilder().withPrefix("v1").build()`)
 * into a structured `{ recvType?, typeArgs?, factoryName?, factorySpecifier?, factoryOwner?,
 * factoryIsDefault?, recvSpecifier?, recvIsDefault?, chain: string[] }` descriptor.
 */
export function buildRecvChainFromExpr(exprNode, ctx, spec) {
    if (!exprNode || !spec?.unwrapChainExpr)
        return null;
    const steps = [];
    let cur = exprNode;
    let rootCall = null;
    for (let depth = 0; depth < 8 && cur; depth++) {
        const ctor = spec.unwrapCtorExpr?.(cur, ctx);
        if (ctor)
            return { recvType: ctor.typeName, ...(ctor.typeArgs?.length ? { typeArgs: ctor.typeArgs } : {}), chain: steps };
        const step = spec.unwrapChainExpr(cur, ctx);
        if (!step)
            break;
        if (!step.viaMember) {
            rootCall = step;
            break;
        }
        steps.unshift(step.name);
        cur = step.receiverExpr;
    }
    if (rootCall)
        return buildRootCallChain(rootCall, steps, ctx);
    const rootName = cur ? spec.receiverExprName?.(cur, ctx) : null;
    if (!rootName || steps.length === 0)
        return null;
    return resolveChainRootReceiver(rootName, steps, ctx, spec);
}

function resolveCallFactoryBinding(callee, recvType, ctx) {
    const flatFactory = callee.recvChain && !callee.recvChain.chain?.length && callee.recvChain.factoryName
        ? callee.recvChain
        : null;
    if (flatFactory) {
        return {
            factoryMeta: {
                factoryName: flatFactory.factoryName,
                factorySpec: flatFactory.factorySpecifier,
                factoryOwner: flatFactory.factoryOwner,
                factoryIsDefault: flatFactory.factoryIsDefault,
            },
            effectiveRecvChain: undefined,
        };
    }
    const recvFactory = !recvType && callee.viaMember && !callee.recvChain
        ? resolveRecvFactory(callee.receiver, ctx)
        : undefined;
    return {
        factoryMeta: resolveCallFactoryMeta(recvFactory, ctx),
        effectiveRecvChain: callee.recvChain,
    };
}

function buildExtractedCallEdge(node, callee, recvType, ctx, spec) {
    const sameFileOnly = !callee.viaMember && Boolean(ctx.shadowedNames?.has(callee.name));
    const imported = !callee.viaMember ? ctx.importedSymbols.get(callee.name) : undefined;
    const recvDefaultImp = recvType ? ctx.importedSymbols.get(recvType) : undefined;
    const { factoryMeta, effectiveRecvChain } = resolveCallFactoryBinding(callee, recvType, ctx);
    const { factoryName, factorySpec, factoryOwner, factoryIsDefault } = factoryMeta;
    const { nsImported, nsSpec, nsFallbackSpec, subModule } = resolveCallNamespaceMeta(callee, recvType, ctx, spec);
    const recvTypeArgs = callee.recvTypeArgs ?? (recvType && callee.receiver ? resolveReceiverTypeArgs(callee.receiver, ctx) : undefined);
    const effectiveSpec = imported?.specifier ?? imported?.fallbackSpecifier ?? nsSpec;
    const effectiveFallbackSpec = imported?.fallbackSpecifier ?? nsFallbackSpec;
    const callEdge = {
        source: ctx.parentId,
        relation: "calls",
        name: imported ? (imported.isDefault ? callee.name : imported.name) : callee.name,
        viaMember: callee.viaMember,
        file: ctx.rel,
        ...(callee.kinds ? { kinds: callee.kinds } : {}),
        ...(effectiveSpec ? { specifier: effectiveSpec } : {}),
        ...(effectiveFallbackSpec ? { fallbackSpecifier: effectiveFallbackSpec } : {}),
        ...(subModule ? { subModule } : {}),
        ...(sameFileOnly ? { sameFileOnly: true } : {}),
        ...(imported?.isDefault ? { isDefault: true } : {}),
        ...(recvDefaultImp?.isDefault ? { recvSpecifier: recvDefaultImp.specifier, recvIsDefault: true } : {}),
        ...(recvTypeArgs?.length ? { recvTypeArgs } : {}),
        ...(effectiveRecvChain ? { recvChain: effectiveRecvChain } : {}),
        ...(callee.isSuper ? { isSuper: true } : {}),
        ...(factoryName ? { factoryName } : {}),
        ...(factorySpec ? { factorySpecifier: factorySpec } : {}),
        ...(factoryOwner ? { factoryOwner } : {}),
        ...(factoryIsDefault ? { factoryIsDefault: true } : {}),
        ...(imported?.typeOnly || nsImported?.typeOnly ? { typeOnly: true } : {}),
    };
    const argCount = spec.argCount?.(node);
    if (argCount !== undefined)
        callEdge.argCount = argCount;
    return withSite(callEdge, callee.siteNode ?? node);
}

function emitExtractedCallEdge(node, ctx, edges, spec) {
    let callee = spec.calleeName(node, ctx);
    if (!callee || (!callee.viaMember && ctx.nonCallableShadows?.has(callee.name)))
        return;
    let recvType = callee.viaMember && !callee.recvChain
        ? resolveReceiverType(callee.receiver, ctx, spec)
        : undefined;
    let recvChain = callee.recvChain;
    if (callee.viaMember && !recvType && !recvChain && callee.receiver && ctx.varRecvChains) {
        const storedChain = scopedLookup(ctx.varRecvChains, ctx.scope, callee.receiver);
        if (storedChain)
            recvChain = storedChain;
    }
    if (spec.adjustUntypedCallee) {
        callee = spec.adjustUntypedCallee(callee, recvType, recvChain);
    }
    if (recvChain && !recvChain.chain?.length && recvChain.recvType && !recvType) {
        recvType = recvChain.recvType;
        if (recvChain.typeArgs?.length && !callee.recvTypeArgs)
            callee = { ...callee, recvTypeArgs: recvChain.typeArgs };
        recvChain = undefined;
    }
    const finalCallee = recvChain !== callee.recvChain ? { ...callee, recvChain } : callee;
    const callEdge = buildExtractedCallEdge(node, finalCallee, recvType, ctx, spec);
    if (spec.isImplicitSelfCall?.(finalCallee, ctx)) {
        edges.push({ ...callEdge, viaMember: true, recvType: ctx.enclosingClass, implicitSelf: true });
        return;
    }
    edges.push(recvType ? { ...callEdge, recvType } : callEdge);
}

function deriveChildShadows(node, desc, ctx, spec) {
    if (desc.kind !== DEF_KIND.FUNCTION && desc.kind !== DEF_KIND.METHOD) {
        return {
            importedSymbols: ctx.importedSymbols,
            shadowedNames: ctx.shadowedNames,
            nonCallableShadows: ctx.nonCallableShadows,
        };
    }
    const { shadowed, nonCallableShadowed } = collectShadowedLocals(node, ctx.lang, spec.isRequireDeclarator);
    const shadowedNames = shadowed.size > 0 ? new Set([...ctx.shadowedNames, ...shadowed]) : ctx.shadowedNames;
    let nonCallableShadows = ctx.nonCallableShadows;
    if (nonCallableShadowed.size > 0 || ctx.nonCallableShadows.has(desc.name)) {
        nonCallableShadows = new Set(ctx.nonCallableShadows);
        nonCallableShadows.delete(desc.name);
        for (const s of nonCallableShadowed)
            nonCallableShadows.add(s);
    }
    const importedSymbols = shadowed.size > 0 && ctx.importedSymbols.size > 0 && [...shadowed].some((s) => ctx.importedSymbols.has(s))
        ? new Map([...ctx.importedSymbols].filter(([local]) => !shadowed.has(local)))
        : ctx.importedSymbols;
    return { importedSymbols, shadowedNames, nonCallableShadows };
}

export function emitExtractedDefNode(node, desc, ctx, out, edges, minted, spec, preWalkHook = null) {
    const idPart = desc.idName ?? desc.name;
    const base = `${ctx.rel}#${[...ctx.scope, idPart].join(".")}`;
    const id = mintId(base, minted);
    const owner = (desc.kind === DEF_KIND.METHOD || desc.kind === DEF_KIND.FIELD)
        ? (desc.owner ?? ctx.enclosingClass ?? undefined)
        : undefined;
    const nodeText = desc.hashNode.text;
    const isDefaultExp = Boolean(desc.isDefaultExport) || Boolean(spec.isDefaultExportNode?.(node));
    const nodeExtras = spec.collectNodeExtras?.(node, desc, ctx) ?? {};
    const returnType = nodeExtras.returnType ?? ctx.bindings.getNodeReturnType?.(node);
    const exported = typeof desc.exported === "boolean"
        ? desc.exported
        : (isDefaultExp || isNodeExported(node, desc.name, ctx));

    const emittedNode = {
        id,
        name: desc.name,
        kind: desc.kind,
        path: ctx.rel,
        span: `L${desc.hashNode.startPosition.row + 1}-L${desc.hashNode.endPosition.row + 1}`,
        signature: clean(ctx.source.slice(desc.hashNode.startIndex, desc.headerEnd)),
        exported,
        origin: "ast",
        body_hash: contentHash(nodeText),
        body_text: searchBody(nodeText),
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
    };
    out.push(emittedNode);
    edges.push(withSite({ source: ctx.parentId, relation: "contains", targetId: id, file: ctx.rel }, desc.hashNode));

    if (spec.isTypeDecl?.(desc.kind) && spec.extractHeritage) {
        edges.push(...spec.extractHeritage(node, id, ctx));
    }
    if (spec.extractDefEdges) {
        edges.push(...spec.extractDefEdges(node, id, ctx));
    }
    if (preWalkHook) {
        preWalkHook(id);
    }

    const enclosingClass = spec.isTypeDecl?.(desc.kind)
        ? desc.name
        : (desc.owner ?? ctx.enclosingClass);
    const shadowState = deriveChildShadows(node, desc, ctx, spec);
    const childCtx = {
        ...ctx,
        scope: [...ctx.scope, idPart],
        enclosingKind: desc.kind,
        parentId: id,
        enclosingClass,
        goReceiverVar: spec.receiverVarFor?.(node) ?? ctx.goReceiverVar,
        ...shadowState,
        rSuperClass: (desc.kind === DEF_KIND.CLASS || desc.kind === DEF_KIND.STRUCT)
            ? (spec.firstClassSuperName?.(node, ctx) ?? ctx.rSuperClass)
            : ctx.rSuperClass,
        ...(spec.deriveChildCtx?.(node, desc, ctx) ?? {}),
    };
    walkNamedChildren(node.namedChildren, childCtx, out, edges, minted, spec);
    spec.postWalkDefNode?.(node, desc, id, childCtx, out, edges, minted);
    return id;
}

export function isDirectCallee(node, callTypes) {
    const parent = node.parent;
    if (!parent || !callTypes.has(parent.type))
        return false;
    return (sameSyntaxNode(parent.childForFieldName("function"), node) ||
        sameSyntaxNode(parent.childForFieldName("name"), node));
}

export function isDeclarationName(node) {
    const parent = node.parent;
    const pt = parent?.type;
    if (pt === "jsx_opening_element" ||
        pt === "jsx_self_closing_element" ||
        pt === "jsx_closing_element")
        return false;
    if (pt === "export_specifier" ||
        pt === "import_specifier" ||
        pt === "namespace_export" ||
        pt === "shorthand_property_identifier_pattern")
        return true;
    if (pt === "pair_pattern" && sameSyntaxNode(parent.childForFieldName("value"), node))
        return true;
    if (pt === "object_assignment_pattern" && sameSyntaxNode(parent.childForFieldName("left"), node))
        return true;
    return sameSyntaxNode(parent?.childForFieldName("name"), node);
}

function emitImportedIdentifierRefEdge(node, callTypes, ctx, edges) {
    const nameText = node.text;
    const imported = ctx.importedSymbols.get(nameText);
    const isSameFile = Boolean(!imported && ctx.sameFileCallables?.has(nameText) && !ctx.shadowedNames?.has(nameText));
    if ((!imported || imported.isNamespace) && !isSameFile)
        return;
    if (isDirectCallee(node, callTypes) || isDeclarationName(node))
        return;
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
    edges.push(withSite({
        source: ctx.parentId,
        relation: "references",
        name: nameText,
        sameFileOnly: true,
        file: ctx.rel,
    }, node));
}

function emitStatementOrExprEdges(node, ctx, edges, spec) {
    if (spec.emitSpecialStatementEdges?.(node, ctx, edges))
        return;
    if (spec.callTypes.has(node.type)) {
        spec.onCallNode?.(node, ctx, edges);
        emitExtractedCallEdge(node, ctx, edges, spec);
        return;
    }
    if (node.type === "identifier") {
        emitImportedIdentifierRefEdge(node, spec.callTypes, ctx, edges);
    }
    else {
        spec.emitMemberRefEdge?.(node, ctx, edges);
    }
}

function walk(node, ctx, out, edges, minted, spec) {
    if (spec.handleCustomWalk?.(node, ctx, out, edges, minted))
        return;
    const t = node.type;
    if (t === "identifier" && node.namedChildCount === 0 && !spec.emitSpecialStatementEdges && !spec.callTypes.has(t)) {
        emitImportedIdentifierRefEdge(node, spec.callTypes, ctx, edges);
        return;
    }
    const desc = spec.describe(node, ctx);
    if (desc) {
        emitExtractedDefNode(node, desc, ctx, out, edges, minted, spec);
        return;
    }
    if (spec.isImport?.(node)) {
        spec.emitImportEdges(node, ctx, edges);
        return;
    }
    emitStatementOrExprEdges(node, ctx, edges, spec);
    if (node.namedChildCount > 0) {
        for (const child of node.namedChildren)
            walk(child, ctx, out, edges, minted, spec);
    }
}

export function walkNamedChildren(children, ctx, out, edges, minted, spec) {
    if (spec.walkNamedChildren) {
        spec.walkNamedChildren(children, ctx, out, edges, minted, ctx.walkFn);
        return;
    }
    for (const child of children)
        walk(child, ctx, out, edges, minted, spec);
}

export function createDepthExtractor(specsByLang) {
    return function extractFile(rel, source, lang = languageOf(rel), opts = null) {
        const grammar = DEPTH_GRAMMARS.get(lang);
        const parseMeta = {};
        const root = grammar ? parseWasm(grammar, source, parseMeta) : null;
        if (!root) {
            return {
                nodes: [
                    {
                        id: rel,
                        name: basename(rel),
                        kind: "file",
                        path: rel,
                        span: `L1-L${Math.max(1, source.split("\n").length)}`,
                        signature: null,
                        exported: true,
                        origin: "ast",
                        body_hash: opts?.bodyHash ?? contentHash(source),
                        chars: source.length,
                        summary_state: "pending",
                        summary: null,
                        crux: null,
                    },
                ],
                rawEdges: [],
                ...(parseMeta.timedOut ? { warning: formatParseTimeoutWarning(rel, parseMeta.timeoutMs) } : {}),
            };
        }
        const spec = specsByLang[lang];
        const bindings = collectBindings(root, lang);
        const importedSymbols = spec.collectImportedSymbols(root, lang);
        if (opts?.includeImportedSymbols instanceof Map) {
            for (const [k, v] of importedSymbols)
                opts.includeImportedSymbols.set(k, v);
        }
        const nodes = [
            {
                id: rel,
                name: basename(rel),
                kind: "file",
                path: rel,
                span: `L1-L${root.endPosition.row + 1}`,
                signature: null,
                exported: true,
                origin: "ast",
                body_hash: opts?.bodyHash ?? contentHash(source),
                chars: source.length,
                summary_state: "pending",
                summary: null,
                crux: null,
            },
        ];
        const rawEdges = [];
        const lines = source.split("\n");
        const ctx = {
            rel,
            source,
            lines,
            lang,
            kinds: spec.kinds,
            scope: [],
            enclosingKind: null,
            parentId: rel,
            bindings,
            enclosingClass: null,
            goReceiverVar: null,
            importedSymbols,
            pyAllExports: EMPTY_SET,
            shadowedNames: EMPTY_SET,
            nonCallableShadows: EMPTY_SET,
            defaultExportNames: new Set(),
            rR6Access: null,
            rGenerics: EMPTY_SET,
            rSuperClass: null,
            varTypeArgs: null,
            extraVarTypes: null,
            extraReturnTypes: null,
            varRecvChains: null,
            sameFileCallables: null,
            walkFn: (n, c, o, e, m) => walk(n, c, o, e, m, spec),
        };
        if (spec.collectFileExtras) {
            Object.assign(ctx, spec.collectFileExtras(root, ctx));
        }
        spec.emitFileExtras?.(root, ctx, rawEdges);
        const minted = new Set([rel]);
        try {
            walkNamedChildren(root.namedChildren, ctx, nodes, rawEdges, minted, spec);
        }
        finally {
            root._tree?.delete?.();
        }
        if (ctx.defaultExportNames.size > 0) {
            for (const n of nodes) {
                if (n.kind === "file")
                    continue;
                const localPart = n.id.slice(rel.length + 1);
                if (!localPart.includes(".") && ctx.defaultExportNames.has(n.name)) {
                    n.exported = true;
                    n.defaultExport = true;
                }
            }
        }
        nodes[0].body_text = fileResidual(source, nodes.slice(1));
        return { nodes, rawEdges };
    };
}

/** Walk a `navigation_expression` chain (`a.b.c`, `self`/`this`, `super`) used by Kotlin/Swift extractors. */
export function extractNavigationChain(nav, selfNodeType, selfName, depth = 0) {
    if (!nav || depth > 4)
        return undefined;
    if (nav.type === "simple_identifier")
        return nav.text;
    if (nav.type === selfNodeType)
        return selfName;
    if (nav.type === "super_expression")
        return "super";
    if (nav.type === "navigation_expression") {
        const head = extractNavigationChain(nav.namedChildren[0], selfNodeType, selfName, depth + 1);
        const suf = nav.namedChildren.find((c) => c.type === "navigation_suffix")?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
        return head && suf ? `${head}.${suf}` : (suf ?? head);
    }
    return undefined;
}

/** Extract callee descriptor for Kotlin/Swift `call_expression` nodes sharing `navigation_expression` syntax. */
export function extractNavigationCalleeName(node, ctx, spec, opts) {
    let target = node.namedChildren[0];
    if (opts.unwrapWrappers) {
        while (target && (target.type === "try_expression" || target.type === "await_expression"))
            target = target.namedChildren[0];
    }
    if (target?.type === "simple_identifier") {
        return {
            name: target.text,
            viaMember: false,
            ...(/^[A-Z]/.test(target.text) ? { kinds: opts.pascalKinds } : {}),
            siteNode: target,
        };
    }
    if (target?.type !== "navigation_expression")
        return null;
    const name = target.namedChildren.find((c) => c.type === "navigation_suffix")?.namedChildren.find((c) => c.type === "simple_identifier");
    if (!name)
        return null;
    const recvExpr = target.namedChildren[0];
    const receiver = extractNavigationChain(recvExpr, opts.selfNodeType, opts.selfName);
    if (receiver) {
        return {
            name: name.text,
            viaMember: true,
            receiver,
            siteNode: name,
            ...(receiver === "super" ? { isSuper: true } : {}),
        };
    }
    const recvChain = recvExpr ? buildRecvChainFromExpr(recvExpr, ctx, spec) : null;
    return { name: name.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: name };
}
