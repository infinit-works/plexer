/**
 * Java depth-tier extraction module.
 */
import { clean } from "./core.js";
import { contentHash } from "../../util/id.js";
import * as H from "./lang-helpers.js";

const JAVA_KINDS = {
    class_declaration: "class",
    interface_declaration: "interface",
    enum_declaration: "enum",
    record_declaration: "struct",
    annotation_type_declaration: "interface",
    annotation_type_element_declaration: "method",
    method_declaration: "method",
    constructor_declaration: "method",
};
const JAVA_TYPE_KINDS = new Set(["class", "interface", "enum", "struct"]);

function describeJava(node, ctx) {
    if (
        ctx.enclosingClass &&
        (node.type === "enum_constant" ||
            (node.type === "variable_declarator" && node.parent?.type === "field_declaration"))
    ) {
        const name = node.childForFieldName("name")?.text;
        const hashNode = node.type === "variable_declarator" ? node.parent : node;
        return name ? { name, kind: "field", headerEnd: hashNode.endIndex, hashNode, owner: ctx.enclosingClass } : null;
    }
    const mapped = JAVA_KINDS[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    if (!name) return null;
    return { name, kind: mapped, headerEnd: H.bodyStartOrEnd(node), hashNode: node };
}

/** The class of `new Handler() { … }`, which has members but no name. */
function anonymousClass(node, ctx, out, edges, minted) {
    const body = node.type === "object_creation_expression" ? H.findChild(node, "class_body") : null;
    if (!body) return false;
    const id = H.pushSyntheticNode(out, edges, minted, ctx, {
        name: "{anonymous}",
        kind: "class",
        node,
        signature: clean(ctx.source.slice(node.startIndex, body.startIndex)),
        exported: false,
        bodyHash: contentHash(node.text),
    });
    const inside = {
        ...ctx,
        scope: [...ctx.scope, "{anonymous}"],
        enclosingKind: "class",
        parentId: id,
        enclosingClass: "{anonymous}",
    };
    for (const child of node.namedChildren) ctx.walkFn(child, child === body ? inside : ctx, out, edges, minted);
    return true;
}

export const javaSpec = H.buildSpec({
    typeKinds: JAVA_TYPE_KINDS,
    importTypes: "import_declaration",
    importSpec: (node) => H.childText(node, "scoped_identifier", "identifier"),
    describe: describeJava,
    handleCustomWalk: anonymousClass,
});
