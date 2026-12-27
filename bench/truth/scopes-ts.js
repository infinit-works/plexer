/**
 * Named function ranges and import ranges of TypeScript files, from the TypeScript parser. `members` pairs the position of
 * each key of a module-level object with the position of the name it holds: `{ sign }` or `{ sign: signToken }`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function typescriptScopes(ts, root, files) {
    const out = {};
    for (const rel of files) {
        const tree = ts.createSourceFile(rel, readFileSync(join(root, rel), "utf8"), ts.ScriptTarget.Latest, true);
        const line = (pos) => tree.getLineAndCharacterOfPosition(pos).line + 1;
        const at = (node) => {
            const { line, character } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
            return `${line}:${character}`;
        };
        const functions = [],
            imports = [],
            members = [];
        const visit = (node) => {
            const named =
                ts.isFunctionLike(node) && !ts.isFunctionTypeNode(node) && node.body
                    ? // `const f = () => {}`, `f = () => {}` in a class, and `{ f: () => {} }` are named by what holds them.
                      (node.name ??
                      (ts.isVariableDeclaration(node.parent) ||
                      ts.isPropertyDeclaration(node.parent) ||
                      ts.isPropertyAssignment(node.parent)
                          ? node.parent.name
                          : null))
                    : null;
            if (named)
                functions.push([
                    line((node.name ? node : node.parent).getStart(tree)),
                    line(node.getEnd()),
                    line(named.getStart(tree)),
                ]);
            if (ts.isShorthandPropertyAssignment(node)) members.push([at(node.name), at(node.name)]);
            if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.initializer))
                members.push([at(node.name), at(node.initializer)]);
            if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
                imports.push([line(node.getStart(tree)), line(node.getEnd())]);
            ts.forEachChild(node, visit);
        };
        visit(tree);
        out[rel] = { functions, imports, members };
    }
    return out;
}
