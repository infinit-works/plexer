/**
 * Python depth-tier extraction module.
 */
import { emitExtractedDefNode } from "./core.js";
import { typeAliasName } from "../types/python.js";
import { sameSyntaxNode } from "./shadow.js";
import * as H from "./lang-helpers.js";

const pyAttrNode = (n) => n.childForFieldName("attribute") ?? n.namedChildren.at(-1);
const pyImportModNode = (node) => node.childForFieldName("module_name") ?? H.findChild(node, "dotted_name", "relative_import");
const pyImportSpecifier = (node) => pyImportModNode(node)?.text ?? null;
const pyAliased = (n) => ({ orig: n.childForFieldName("name")?.text ?? n.namedChildren[0]?.text, alias: n.childForFieldName("alias")?.text ?? n.namedChildren[1]?.text });

function pyStringText(node, strict = false) {
    if (node?.type !== "string" || (strict && H.findChild(node, "interpolation"))) return null;
    const sc = H.childText(node, "string_content");
    if (sc !== null) return strict ? sc.trim() : sc;
    return strict ? node.text.replace(/^[rbuRBU]*(['"]{1,3})([\s\S]*)\1$/, "$2").trim() : node.text.replace(/^['"]|['"]$/g, "");
}

function pythonFromImportItems(node) {
    const items = [];
    const modNode = pyImportModNode(node);
    for (const child of node.namedChildren) {
        if (sameSyntaxNode(child, modNode) || child.type === "wildcard_import") continue;
        if (child.type === "aliased_import") {
            const { orig, alias } = pyAliased(child);
            if (orig) items.push({ name: orig, local: alias || orig });
        }
        else if (child.type === "dotted_name" || child.type === "identifier") items.push({ name: child.text, local: child.text });
    }
    return items;
}

function collectPythonImportedSymbols(root) {
    return H.collectImports(root, ["import_statement", "import_from_statement"], (node, out) => {
        if (node.type === "import_statement") {
            for (const child of node.namedChildren) {
                if (child.type === "aliased_import") {
                    const { orig, alias } = pyAliased(child);
                    if (orig && alias) out.set(alias, { specifier: orig, isNamespace: true });
                }
                else if (child.type === "dotted_name") {
                    const rootPkg = child.text.split(".")[0];
                    out.set(rootPkg, { specifier: rootPkg, isNamespace: true });
                }
            }
            return;
        }
        const specifier = pyImportSpecifier(node);
        if (!specifier) return;
        for (const item of pythonFromImportItems(node)) out.set(item.local, { name: item.name, specifier });
    });
}

function collectPythonExtras(root) {
    const pyAllExports = new Set();
    for (const stmt of root.namedChildren) {
        const assign = stmt.type === "expression_statement" ? stmt.namedChildren[0] : stmt;
        const rhs = assign?.type === "assignment" && assign.childForFieldName("left")?.text === "__all__" ? assign.childForFieldName("right") : null;
        if (rhs?.type === "list" || rhs?.type === "tuple") {
            for (const el of rhs.namedChildren) {
                const sc = pyStringText(el);
                if (sc) pyAllExports.add(sc);
            }
        }
    }
    return { pyAllExports };
}

function describePy(node, ctx) {
    if (node.type === "type_alias_statement") {
        const nameNode = typeAliasName(node);
        return { name: nameNode.text, nameNode, kind: "type", headerEnd: node.endIndex, hashNode: node };
    }
    if (node.type === "expression_statement") {
        const inClass = ctx.enclosingKind === "class" && node.parent?.type === "block" && node.parent?.parent?.type === "class_definition";
        const expr = (inClass || (ctx.enclosingKind === null && node.parent?.type === "module")) && node.namedChildren.length === 1 ? node.namedChildren[0] : null;
        const left = expr?.type === "assignment" ? expr.childForFieldName("left") : null;
        const name = left?.type === "identifier" ? left.text : null;
        if (!name || name === "__all__" || (name.startsWith("__") && name.endsWith("__"))) return null;
        const hasType = Boolean(expr.childForFieldName("type"));
        const isUpper = /^[A-Z][A-Z0-9_]*$/.test(name);
        if (inClass) return hasType || isUpper || expr.childForFieldName("right")?.type === "call" ? { name, nameNode: left, kind: "field", headerEnd: expr.endIndex, hashNode: node } : null;
        return hasType || isUpper ? { name, nameNode: left, kind: isUpper ? "constant" : "variable", headerEnd: expr.endIndex, hashNode: node } : null;
    }
    const mapped = ctx.kinds[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    return name ? { name, kind: mapped === "function" && ctx.enclosingKind === "class" ? "method" : mapped, headerEnd: H.bodyStartOrEnd(node), hashNode: node } : null;
}

function pyDotPrefix(head, rawRef, cutChar = null) {
    if (!head || /[\s/\\]/.test(head)) return null;
    const cut = cutChar ? head.indexOf(cutChar) : -1;
    const part = cut > 0 ? head.slice(0, cut) : head;
    const dotIdx = part.lastIndexOf(".");
    return dotIdx >= 0 ? { prefixDir: part.slice(0, dotIdx + 1), rawRef } : null;
}

function pyExtractModulePrefix(argNode) {
    if (!argNode) return null;
    if (argNode.type === "string" && H.findChild(argNode, "interpolation")) {
        const first = H.findChild(argNode, "string_content");
        const interp = H.findChild(argNode, "interpolation");
        return first && interp && first.endIndex <= interp.startIndex ? pyDotPrefix(first.text.trim(), argNode.text) : null;
    }
    if (argNode.type === "binary_operator") {
        const op = argNode.childForFieldName("operator")?.text;
        if (op === "+" || op === "%") return pyDotPrefix(pyStringText(argNode.childForFieldName("left"), true), argNode.text, op === "%" ? "%" : null);
    }
    if (argNode.type === "call") {
        const fn = argNode.childForFieldName("function");
        if (fn?.type === "attribute" && pyAttrNode(fn)?.text === "format")
            return pyDotPrefix(pyStringText(fn.childForFieldName("object"), true), argNode.text, "{");
    }
    return null;
}

function resolvePyRelativePackage(specOrPrefix, args) {
    const pkgKw = args.slice(1).find((a) => a?.type === "keyword_argument" && a.childForFieldName("name")?.text === "package");
    const pkgArg = pyStringText(pkgKw ? pkgKw.childForFieldName("value") : (args[1]?.type !== "keyword_argument" ? args[1] : null), true);
    const dots = specOrPrefix.match(/^\.+/)?.[0].length ?? 0;
    if (!pkgArg || /[\s/\\]/.test(pkgArg) || dots === 0) return specOrPrefix;
    const pkgParts = pkgArg.replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);
    if (dots - 1 > pkgParts.length) return specOrPrefix;
    const base = (dots > 1 ? pkgParts.slice(0, pkgParts.length - (dots - 1)) : pkgParts).join(".");
    const rest = specOrPrefix.slice(dots);
    return base ? (rest ? `${base}.${rest}` : base) : (rest || specOrPrefix);
}

function emitPyDynamicImportEdge(node, ctx, edges) {
    const fn = node.childForFieldName("function");
    const isDunder = fn?.type === "identifier" && fn.text === "__import__";
    const isImportMod = (fn?.type === "identifier" && fn.text === "import_module") || (fn?.type === "attribute" && pyAttrNode(fn)?.text === "import_module");
    const args = (isDunder || isImportMod) ? (node.childForFieldName("arguments")?.namedChildren ?? []) : [];
    if (!args.length) return;
    const firstArg = args[0]?.type === "keyword_argument" ? args[0].childForFieldName("value") : args[0];
    const resolveSpec = (s) => (isImportMod && s.startsWith(".") ? resolvePyRelativePackage(s, args) : s);
    const spec = pyStringText(firstArg, true);
    const baseKind = isDunder ? "py_dunder_import" : "py_import_module";
    if (spec && !/[\s/\\]/.test(spec)) {
        const resolved = resolveSpec(spec);
        H.emitImportEdge(resolved, firstArg, ctx, edges);
        H.pushEdge(edges, { source: ctx.rel, relation: "dynamic_load", specifier: resolved, rawRef: spec, refKind: baseKind, file: ctx.rel }, firstArg);
        return;
    }
    const prefixInfo = pyExtractModulePrefix(firstArg);
    if (prefixInfo?.prefixDir) {
        H.pushEdge(edges, { source: ctx.rel, relation: "dynamic_load", prefixDir: resolveSpec(prefixInfo.prefixDir), rawRef: prefixInfo.rawRef, refKind: `${baseKind}_prefix`, file: ctx.rel }, firstArg);
    }
}

function emitPyImportEdges(node, ctx, edges) {
    const spec = pyImportSpecifier(node);
    if (!spec) return;
    H.emitImportEdge(spec, node, ctx, edges);
    if (node.type !== "import_from_statement") return;
    if (H.findChild(node, "wildcard_import")) {
        H.pushEdge(edges, { source: ctx.rel, relation: "reexports", specifier: spec, star: true, file: ctx.rel }, node);
        return;
    }
    const isInitPy = ctx.rel === "__init__.py" || ctx.rel.endsWith("/__init__.py");
    const isReexport = isInitPy || Boolean(ctx.pyAllExports?.size);
    const isBareRel = /^\.+$/.test(spec);
    for (const item of pythonFromImportItems(node)) {
        if (isReexport) {
            if (!isInitPy && !ctx.pyAllExports?.has(item.local)) continue;
            H.pushEdge(edges, {
                source: ctx.rel, relation: "reexports", specifier: isBareRel ? `${spec}${item.name}` : spec,
                ...(isBareRel ? { fallbackSpecifier: spec } : {}), exportedName: item.local, localName: item.name, file: ctx.rel,
            }, node);
        }
        else H.pushEdge(edges, { source: ctx.rel, relation: "imports", specifier: `${spec}${isBareRel ? "" : "."}${item.name}`, optionalSubmodule: true, file: ctx.rel }, node);
    }
}

export const pythonSpec = H.buildSpec({
    kinds: { class_definition: "class", function_definition: "function" },
    callTypes: ["call"],
    typeKinds: ["class"],
    importTypes: ["import_statement", "import_from_statement"],
    describe: describePy,
    collectImportedSymbols: collectPythonImportedSymbols,
    collectFileExtras: collectPythonExtras,
    docstringText: (_node, nodeText) => nodeText,
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        if (node.type !== "decorated_definition") return false;
        const defChild = H.findChild(node, "function_definition", "class_definition");
        const desc = defChild ? describePy(defChild, ctx) : null;
        if (!desc) return false;
        const decorators = node.namedChildren.filter((c) => c.type === "decorator");
        emitExtractedDefNode(defChild, desc, ctx, out, edges, minted, pythonSpec, (defId) => {
            const decCtx = { ...ctx, parentId: defId };
            for (const dec of decorators) for (const c of dec.namedChildren) ctx.walkFn(c, decCtx, out, edges, minted);
        });
        return true;
    },
    onCallNode: emitPyDynamicImportEdge,
    emitImportEdges: emitPyImportEdges,
});
