/**
 * R depth-tier extraction module (plain functions, S3 generics/methods, S4, R6, mixins).
 */
import * as H from "./lang-helpers.js";
import {
    argument,
    argumentsOf,
    assignment,
    BASE_GENERICS,
    calledName,
    isClassWithMembers,
    MEMBER_LISTS,
    memberLists,
    pathOf,
    splitsOf,
    strings,
} from "../types/r.js";

const stringIn = (node) => (node?.type === "string" ? H.childText(node, "string_content") : null);

/** The generic functions of a file: those that call `UseMethod`. */
function genericsOf(root) {
    const rGenerics = new Set();
    H.walkAst(root, (node) => {
        const { name, value } = assignment(node) ?? {};
        if (name?.type !== "identifier" || value.type !== "function_definition") return;
        H.walkAst(value.childForFieldName("body"), (inside) => {
            if (calledName(inside) === "UseMethod") rGenerics.add(stringIn(argumentsOf(inside)[0]?.value) || name.text);
        });
    });
    return { rGenerics };
}

function describeAssigned({ name, value }, node, ctx) {
    if (name.type !== "identifier") return null;
    if (isClassWithMembers(value))
        return { name: name.text, kind: "class", headerEnd: H.firstParenLineEnd(ctx.source, value), hashNode: value };
    if (value.type !== "function_definition") return null;
    const body = value.childForFieldName("body"),
        code = value === node ? body.childForFieldName("lhs") : body;
    const described = { headerEnd: code?.startIndex ?? value.endIndex, hashNode: value };
    const method = splitsOf(name.text).findLast(
        ([generic]) => ctx.rGenerics.has(generic) || BASE_GENERICS.has(generic),
    );
    if (!method) return { name: name.text, kind: "function", ...described };
    const [generic, owner] = method;
    return { name: generic, idName: `${owner}.${generic}`, kind: "method", owner, ...described };
}

/** `setClass("User", …)` and `setMethod("show", "User", function(object) …)`. */
function describeS4(node, ctx) {
    const called = calledName(node),
        name = stringIn(argument(node, called === "setClass" ? "Class" : "f", 0));
    if (called === "setClass")
        return name ? { name, kind: "class", headerEnd: H.firstParenLineEnd(ctx.source, node), hashNode: node } : null;
    if (called !== "setMethod") return null;
    const owner = stringIn(strings(argument(node, "signature", 1))[0]),
        definition = argument(node, "definition", 2);
    return name && owner && definition?.type === "function_definition"
        ? {
              name,
              idName: `${owner}.${name}`,
              kind: "method",
              headerEnd: H.bodyStartOrEnd(definition),
              hashNode: definition,
              owner,
          }
        : null;
}

function describeR(node, ctx) {
    const assigned = assignment(node);
    if (assigned) return describeAssigned(assigned, node, ctx);
    if (node.type === "call") return describeS4(node, ctx);
    const name = node.type === "argument" && ctx.rR6Access !== null ? node.childForFieldName("name") : null,
        value = node.childForFieldName("value");
    return name?.type === "identifier" && value?.type === "function_definition"
        ? { name: name.text, kind: "method", headerEnd: H.bodyStartOrEnd(value), hashNode: value }
        : null;
}

/** The members in `public = list(…)` and the like. */
function walkMembers(node, ctx, out, edges, minted) {
    if (ctx.enclosingKind !== "class" || ctx.rR6Access !== null || node.type !== "argument") return false;
    const access = node.childForFieldName("name")?.text,
        lists = MEMBER_LISTS.has(access) ? memberLists(node.childForFieldName("value")) : [];
    const inside = { ...ctx, rR6Access: access };
    for (const list of lists)
        for (const member of list.childForFieldName("arguments").namedChildren)
            ctx.walkFn(member, inside, out, edges, minted);
    return lists.length > 0;
}

export const rSpec = H.buildSpec({
    typeKinds: ["class", "struct"],
    describe: describeR,
    collectFileExtras: genericsOf,
    deriveChildCtx: () => ({ rR6Access: null }),
    isImport: (node) =>
        ["library", "require", "source"].includes(calledName(node)) &&
        node.childForFieldName("function").type === "identifier",
    emitImportEdges(node, ctx, edges) {
        const value = argumentsOf(node)[0]?.value,
            isFile = calledName(node) === "source";
        H.emitImportEdge(
            isFile ? pathOf(value) : value?.type === "identifier" ? value.text : stringIn(value),
            node,
            ctx,
            edges,
        );
    },
    handleCustomWalk: walkMembers,
});
