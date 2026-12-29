/**
 * Go depth-tier extraction module.
 */
import { contentHash } from "../../util/id.js";
import { clean, emitExtractedDefNode } from "./core.js";
import * as H from "./lang-helpers.js";
import { isExported } from "./visibility.js";
import { goImportSpecifier } from "../types/go.js";

function collectGoImportedPackages(root) {
    return H.collectImports(root, "import_spec", (node, out) => {
        const specifier = goImportSpecifier(node);
        if (!specifier) return;
        const alias = H.childText(node, "package_identifier", "blank_identifier", "dot");
        // Only the package itself says its name.
        if (alias !== "_" && alias !== ".") out.set(alias ?? specifier, { specifier, isNamespace: true });
    });
}

function describeGo(node) {
    const t = node.type,
        name = t === "method_elem" ? H.childText(node, "field_identifier") : node.childForFieldName("name")?.text;
    if (!name) return null;
    if (t === "method_elem") return { name, kind: "method", headerEnd: node.endIndex, hashNode: node };
    if (t === "function_declaration" || t === "method_declaration") {
        // `Store` in `(s *Store[T])`.
        const owner = H.findDescendant(node.childForFieldName("receiver"), "type_identifier")?.text;
        const kind = t === "method_declaration" ? "method" : "function";
        return {
            name,
            ...(owner ? { idName: `${owner}.${name}`, owner } : {}),
            kind,
            headerEnd: H.bodyStartOrEnd(node),
            hashNode: node,
        };
    }
    if (t === "type_spec" || t === "type_alias") {
        const type = node.childForFieldName("type"),
            kind = type?.type === "struct_type" ? "struct" : type?.type === "interface_type" ? "interface" : "type";
        return { name, kind, headerEnd: type && kind !== "type" ? type.startIndex : node.endIndex, hashNode: node };
    }
    return null;
}

export const goSpec = H.buildSpec({
    typeKinds: ["struct", "interface", "type"],
    importTypes: "import_spec",
    importSpec: goImportSpecifier,
    describe: describeGo,
    collectImportedSymbols: collectGoImportedPackages,
    /** A declaration can have several names: `X, Y int`. */
    handleCustomWalk(node, ctx, out, edges, minted) {
        const isField = node.type === "field_declaration" && ctx.enclosingKind === "struct";
        if (!isField && (!/^(?:const|var)_spec$/.test(node.type) || ctx.enclosingKind !== null)) return false;
        const names = node.childrenForFieldName("name").filter(({ text }) => text !== "_"),
            kind = isField ? "field" : node.type === "const_spec" ? "constant" : "variable";
        if (!names.length) return false;
        emitExtractedDefNode(
            node,
            { name: names[0].text, nameNode: names[0], kind, headerEnd: node.endIndex, hashNode: node },
            ctx,
            out,
            edges,
            minted,
            goSpec,
        );
        if (names.length > 1) {
            const bodyHash = contentHash(node.text),
                signature = clean(ctx.source.slice(node.startIndex, node.endIndex));
            for (let i = 1; i < names.length; i++) {
                const name = names[i];
                H.pushSyntheticNode(out, edges, minted, ctx, {
                    name: name.text,
                    nameNode: name,
                    kind,
                    node,
                    signature: signature ?? name.text,
                    exported: isExported(ctx.lang, node, name.text, ctx),
                    bodyHash,
                    ...(isField ? { owner: ctx.enclosingClass ?? undefined } : {}),
                });
            }
        }
        return true;
    },
});
