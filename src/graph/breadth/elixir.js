import { enclosingContainerDef, firstBreadthDesc, walkBreadth } from "./shared.js";

function findElixirKeyword(argsNode, keyName) {
    for (let i = 1; i < (argsNode?.namedChildCount ?? 0); i++) {
        const kw = argsNode.namedChild(i);
        if (kw?.type !== "keywords") continue;
        for (let j = 0; j < kw.namedChildCount; j++) {
            const pair = kw.namedChild(j);
            if (pair?.type === "pair" && pair.childForFieldName?.("key")?.text?.replace(/[:\s]/g, "") === keyName) {
                const v = pair.childForFieldName?.("value")?.text?.trim();
                if (v) return v;
            }
        }
    }
    return null;
}

export function extractElixirImports(n, specs, aliases) {
    if (n.type !== "call") return;
    const t = n.childForFieldName?.("target")?.text;
    if (t !== "alias" && t !== "import" && t !== "use" && t !== "require") return;
    const isAlias = t === "alias";
    for (let i = 0; i < n.namedChildCount; i++) {
        const c = n.namedChild(i);
        if (c.type !== "arguments" || !c.namedChildCount) continue;
        const arg = c.namedChild(0), explicitAs = isAlias ? findElixirKeyword(c, "as") : null;
        if (arg?.type === "alias") {
            const mod = arg.text.trim();
            specs.push(mod);
            const shortName = explicitAs || (isAlias ? mod.split(".").pop() : null);
            if (aliases && shortName) aliases.set(shortName, mod);
        } else if (arg?.type === "dot") {
            const left = arg.childForFieldName?.("left")?.text?.trim(), right = arg.childForFieldName?.("right");
            if (!left || right?.type !== "tuple") continue;
            for (let j = 0; j < right.namedChildCount; j++) {
                const subNode = right.namedChild(j);
                if (subNode?.type !== "alias") continue;
                const sub = subNode.text?.trim();
                if (!sub) continue;
                const mod = `${left}.${sub}`;
                specs.push(mod);
                if (aliases && isAlias) aliases.set(sub.split(".").pop(), mod);
            }
        }
    }
}

export function extractElixirExtras(root, rel, defs, mkDef, rawEdges) {
    walkBreadth(root, (n) => {
        if (n.type !== "call") return;
        const tgt = n.childForFieldName?.("target")?.text?.trim(), ownerDef = enclosingContainerDef(defs, n.startIndex);
        if (tgt === "defstruct" || tgt === "defexception") {
            mkDef(tgt === "defexception" ? "exception" : "struct", "struct", n, ownerDef?.name ?? null);
        } else if (tgt === "defimpl") {
            const args = firstBreadthDesc(n, "arguments"), proto = args?.namedChild(0)?.type === "alias" ? args.namedChild(0).text.trim() : null;
            if (!proto) return;
            const forType = findElixirKeyword(args, "for");
            if (forType || ownerDef) {
                rawEdges.push({ source: ownerDef?.id ?? rel, ...(forType ? { ownerName: forType } : {}), relation: "implements", file: rel, name: proto, line: n.startPosition.row + 1 });
            }
        } else if ((tgt === "behaviour" || tgt === "impl") && n.parent?.type === "unary_operator") {
            const mod = firstBreadthDesc(n, "alias")?.text;
            if (mod) rawEdges.push({ source: ownerDef ? ownerDef.id : rel, relation: "implements", file: rel, name: mod, line: n.startPosition.row + 1 });
        }
    });
}
