import { enclosingContainerDef, firstBreadthDesc } from "./shared.js";

function recordElixirDotAlias(arg, out, aliases, isAliasDirective) {
    const left = arg.childForFieldName?.("left")?.text?.trim();
    const right = arg.childForFieldName?.("right");
    if (!left || right?.type !== "tuple")
        return;
    for (let i = 0; i < right.namedChildCount; i++) {
        const sub = right.namedChild(i)?.text?.trim();
        if (!sub)
            continue;
        const mod = `${left}.${sub}`;
        out.push(mod);
        if (aliases && isAliasDirective)
            aliases.set(sub.split(".").pop(), mod);
    }
}

function extractElixirAliasArgs(arg, out, aliases, isAliasDirective = false, explicitAs = null) {
    if (!arg)
        return;
    if (arg.type === "alias") {
        const mod = arg.text.trim();
        out.push(mod);
        if (aliases) {
            const shortName = explicitAs || (isAliasDirective ? mod.split(".").pop() : null);
            if (shortName)
                aliases.set(shortName, mod);
        }
    }
    else if (arg.type === "dot") {
        recordElixirDotAlias(arg, out, aliases, isAliasDirective);
    }
}

function extractElixirKeywordAs(argsNode) {
    for (let i = 1; i < (argsNode?.namedChildCount ?? 0); i++) {
        const arg = argsNode.namedChild(i);
        if (arg?.type !== "keywords")
            continue;
        for (let j = 0; j < arg.namedChildCount; j++) {
            const pair = arg.namedChild(j);
            if (pair?.type !== "pair")
                continue;
            const k = pair.childForFieldName?.("key")?.text?.replace(/[:\s]/g, "");
            if (k === "as") {
                const v = pair.childForFieldName?.("value")?.text?.trim();
                if (v)
                    return v;
            }
        }
    }
    return null;
}

export function extractElixirImports(n, specs, aliases) {
    if (n.type !== "call")
        return;
    const t = n.childForFieldName?.("target")?.text;
    if (t !== "alias" && t !== "import" && t !== "use" && t !== "require")
        return;
    for (let i = 0; i < n.namedChildCount; i++) {
        const c = n.namedChild(i);
        if (c.type === "arguments" && c.namedChildCount > 0) {
            const explicitAs = t === "alias" ? extractElixirKeywordAs(c) : null;
            extractElixirAliasArgs(c.namedChild(0), specs, aliases, t === "alias", explicitAs);
        }
    }
}

function findElixirDefimplForType(args) {
    for (let i = 1; i < (args?.namedChildCount ?? 0); i++) {
        const kw = args.namedChild(i);
        if (kw?.type !== "keywords")
            continue;
        for (let j = 0; j < kw.namedChildCount; j++) {
            const pair = kw.namedChild(j);
            const k = pair?.childForFieldName?.("key")?.text?.replace(/[:\s]/g, "");
            if (k === "for")
                return pair.childForFieldName?.("value")?.text?.trim() ?? null;
        }
    }
    return null;
}

function recordElixirDefimpl(n, rel, ownerDef, rawEdges) {
    const args = firstBreadthDesc(n, "arguments");
    const proto = args?.namedChild(0)?.type === "alias" ? args.namedChild(0).text.trim() : null;
    if (!proto)
        return;
    const forType = findElixirDefimplForType(args);
    if (forType) {
        rawEdges.push({
            source: ownerDef?.id ?? rel,
            ownerName: forType,
            relation: "implements",
            file: rel,
            name: proto,
            line: n.startPosition.row + 1,
        });
    }
    else if (ownerDef) {
        rawEdges.push({
            source: ownerDef.id,
            relation: "implements",
            file: rel,
            name: proto,
            line: n.startPosition.row + 1,
        });
    }
}

function recordElixirCallExtra(n, rel, defs, mkDef, rawEdges) {
    const tgt = n.childForFieldName?.("target")?.text?.trim();
    const ownerDef = enclosingContainerDef(defs, n.startIndex);
    if (tgt === "defstruct" || tgt === "defexception") {
        mkDef(tgt === "defexception" ? "exception" : "struct", "struct", n, ownerDef?.name ?? null);
    }
    else if (tgt === "defimpl") {
        recordElixirDefimpl(n, rel, ownerDef, rawEdges);
    }
    else if ((tgt === "behaviour" || tgt === "impl") && n.parent?.type === "unary_operator") {
        const mod = firstBreadthDesc(n, "alias")?.text;
        if (mod) {
            rawEdges.push({
                source: ownerDef ? ownerDef.id : rel,
                relation: "implements",
                file: rel,
                name: mod,
                line: n.startPosition.row + 1,
            });
        }
    }
}

function visitElixirExtraNode(n, rel, defs, mkDef, rawEdges) {
    if (n.type === "call")
        recordElixirCallExtra(n, rel, defs, mkDef, rawEdges);
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c)
            visitElixirExtraNode(c, rel, defs, mkDef, rawEdges);
    }
}

export function extractElixirExtras(root, rel, defs, mkDef, rawEdges) {
    visitElixirExtraNode(root, rel, defs, mkDef, rawEdges);
}
