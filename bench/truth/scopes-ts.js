/** Named function ranges and import ranges of TypeScript files, from the TypeScript parser. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function typescriptScopes(ts, root, files) {
    const out = {};
    for (const rel of files) {
        const tree = ts.createSourceFile(rel, readFileSync(join(root, rel), "utf8"), ts.ScriptTarget.Latest, true);
        const line = (pos) => tree.getLineAndCharacterOfPosition(pos).line + 1;
        const functions = [], imports = [];
        const visit = (node) => {
            const named = ts.isFunctionLike(node) && !ts.isFunctionTypeNode(node) && node.body
                // `const f = () => {}`, `f = () => {}` in a class, and `{ f: () => {} }` are named by what holds them.
                ? node.name ?? ((ts.isVariableDeclaration(node.parent) || ts.isPropertyDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)) ? node.parent.name : null)
                : null;
            if (named) functions.push([line((node.name ? node : node.parent).getStart(tree)), line(node.getEnd()), line(named.getStart(tree))]);
            const moduleLink = ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier);
            if (moduleLink) imports.push([line(node.getStart(tree)), line(node.getEnd())]);
            ts.forEachChild(node, visit);
        };
        visit(tree);
        out[rel] = { functions, imports };
    }
    return out;
}
