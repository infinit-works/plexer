/** The definitions, imports and exports of TypeScript and JavaScript files, with and without JSX. */
import { bodyStartOrEnd, findChild, pushSyntheticNode, withSite } from "./lang-helpers.js";
import { tsDefaultExported } from "./visibility.js";
import { contentHash } from "../../util/id.js";
import { field, named } from "../types/nodes.js";
import { WHOLE } from "../types/terms.js";

const FUNCTION_VALUES = new Set(["arrow_function", "function", "function_expression", "generator_function"]);
const CLASSES = new Set(["class", "class_declaration", "abstract_class_declaration"]);
const FUNCTIONS = new Set([...FUNCTION_VALUES, "function_declaration", "generator_function_declaration"]);
const KINDS = {
    class_declaration: "class",
    abstract_class_declaration: "class",
    class: "class",
    function_declaration: "function",
    generator_function_declaration: "function",
    function_signature: "function",
    method_definition: "method",
    method_signature: "method",
    abstract_method_signature: "method",
    interface_declaration: "interface",
    type_alias_declaration: "type",
    enum_declaration: "enum",
    internal_module: "module",
    module_declaration: "module",
};
const NAME = /^[A-Za-z_$][\w$]*$/;

const hasToken = (node, type) => node.children.some((child) => !child.isNamed && child.type === type);
const stringIn = (node) =>
    node?.type === "string" ? (findChild(node, "string_fragment")?.text ?? node.text.slice(1, -1)) : null;
const isRelative = (path) => /^\.\.?\//.test(path ?? "");
const argumentsOf = (call) => named(field(call, "arguments"));
const kindOfValue = (name) => (/^[A-Z][A-Z0-9_]*$/.test(name) ? "constant" : "variable");
const headerBefore = (value, node) => field(value, "body")?.startIndex ?? node.endIndex;

/** The text of what is called without spaces, when it is as short as `import.meta.resolve`. */
const calleeOf = (call) => {
    const callee = field(call, "function");
    return callee && callee.endIndex - callee.startIndex < 40 ? callee.text.replace(/\s+/g, "") : "";
};

const specifierOf = (node) => stringIn(findChild(findChild(node, "import_require_clause") ?? node, "string"));

const pushFileEdge = (edges, ctx, relation, fields, site) =>
    edges.push(withSite({ source: ctx.rel, relation, ...fields, file: ctx.rel }, site));

/** `import type …` and `export type …`, also `export type * from "./x"`, which the grammar does not know. */
const isTypeStatement = (node) => /^\w+\s+type\b/.test(node.text);
const isTypeOnlySpecifier = (specifier) => hasToken(specifier, "type");

function isTypeOnlyImport(node) {
    const clause = findChild(node, "import_clause"),
        specifiers = named(findChild(clause, "named_imports"));
    return (
        isTypeStatement(node) ||
        (specifiers.length > 0 &&
            !findChild(clause, "identifier", "namespace_import") &&
            specifiers.every(isTypeOnlySpecifier))
    );
}

// ── Modules that are loaded in an expression ─────────────────────────────────

/** `"./a.js"` in `new URL("./a.js", import.meta.url)`, also with `.href`. */
function urlArgument(node) {
    const url =
        node?.type === "member_expression" && field(node, "property").text === "href" ? field(node, "object") : node;
    const [path, base] =
        url?.type === "new_expression" && field(url, "constructor").text === "URL" ? argumentsOf(url) : [];
    return base?.text.replace(/\s+/g, "") === "import.meta.url" ? path : null;
}

function relativeUrl(node) {
    const site = urlArgument(node),
        specifier = stringIn(site);
    return isRelative(specifier) ? { specifier, site } : null;
}

/** The folder and the extension in `./pages/${name}.js` or `"./pages/" + name`. */
function prefixOf(node) {
    const isTemplate = node?.type === "template_string",
        raw = isTemplate ? node.text.slice(1, -1) : node?.text;
    const start = isTemplate
        ? /^([^$]|\$(?!\{))*(?=\$\{)/.exec(raw)?.[0].trim()
        : node?.type === "binary_expression" && field(node, "operator").text === "+"
          ? stringIn(field(node, "left"))
          : null;
    const [folder] = /^(?:\.\.?)?\/(?:.*\/)?/.exec(start ?? "") ?? [];
    if (!folder || /^(?:\.\.?)?\/$/.test(folder)) return null;
    return {
        prefixDir: folder,
        suffix: isTemplate ? /\}[^}]*?(\.[a-z0-9]{1,6})\s*$/i.exec(raw)?.[1] : undefined,
        rawRef: raw,
    };
}

const LOADERS = new Map([
    ["require", "require"],
    ["import", "dynamic_import"],
    ["require.resolve", "require_resolve"],
    ["import.meta.resolve", "require_resolve"],
]);

/** The module that a call such as `require("./a")` or `import(`./pages/${name}.js`)` loads, or the folder it is in. */
function loadedBy(call) {
    const kind = LOADERS.get(calleeOf(call));
    if (!kind) return null;
    const [first] = argumentsOf(call),
        url = kind === "dynamic_import" ? urlArgument(first) : null,
        site = url ?? first,
        specifier = stringIn(site);
    const refKind = url ? `${kind}_url` : kind,
        prefix = specifier === null ? prefixOf(site) : null;
    if (specifier && (!url || isRelative(specifier))) return { specifier, refKind, site };
    return prefix ? { ...prefix, refKind: `${refKind}_prefix`, site } : null;
}

const unwrapAwait = (node) => (node?.type === "await_expression" ? node.namedChildren[0] : node);
const requiredBy = (value) =>
    unwrapAwait(value)?.type === "call_expression" ? loadedBy(unwrapAwait(value))?.specifier : undefined;

// ── Imported and exported names ──────────────────────────────────────────────

function collectImportClause(node, specifier, out) {
    const clause = findChild(node, "import_clause"),
        typeOnly = isTypeStatement(node),
        flag = typeOnly ? { typeOnly } : {};
    const own = findChild(clause, "identifier")?.text,
        all = findChild(findChild(clause, "namespace_import"), "identifier")?.text;
    if (own) out.set(own, { name: "default", local: own, specifier, isDefault: true, ...flag });
    if (all) out.set(all, { local: all, specifier, isNamespace: true, ...flag });
    for (const one of named(findChild(clause, "named_imports"))) {
        const name = field(one, "name")?.text;
        if (name)
            out.set(field(one, "alias")?.text ?? name, {
                name,
                specifier,
                ...(name === "default" ? { isDefault: true } : {}),
                ...(typeOnly || isTypeOnlySpecifier(one) ? { typeOnly: true } : {}),
            });
    }
}

/** `const { a, b: c } = require("./x")` */
function collectRequired(node, out) {
    const value = field(node, "value"),
        member = value?.type === "member_expression" ? field(value, "property").text : null;
    const specifier = requiredBy(member ? field(value, "object") : value),
        target = field(node, "name");
    if (!specifier) return;
    if (target.type === "identifier") {
        const local = target.text,
            isDefault = !member || member === "default";
        out.set(
            local,
            isDefault ? { name: "default", local, specifier, isDefault } : { name: member, local, specifier },
        );
    } else if (target.type === "object_pattern" && !member) {
        for (const one of target.namedChildren) {
            const [local] = identifiersIn(one),
                name = field(one, "key")?.text ?? local?.text;
            if (local) out.set(local.text, { name, specifier });
        }
    }
}

function collectImportedSymbols(root) {
    const out = new Map(),
        pending = [root];
    while (pending.length) {
        const node = pending.pop(),
            specifier = /^import_(?:statement|alias)$/.test(node.type) ? specifierOf(node) : null;
        if (specifier) {
            const local = findChild(
                node.type === "import_alias" ? node : findChild(node, "import_require_clause"),
                "identifier",
            )?.text;
            if (local) out.set(local, { name: "default", local, specifier, isDefault: true });
            else collectImportClause(node, specifier, out);
        } else {
            if (node.type === "variable_declarator") collectRequired(node, out);
            if (!FUNCTIONS.has(node.type) && !CLASSES.has(node.type) && node.type !== "method_definition")
                pending.push(...node.namedChildren.toReversed());
        }
    }
    return out;
}

function unwrapExpr(node) {
    let cur = node;
    while (cur) {
        if (
            cur.type === "parenthesized_expression" ||
            cur.type === "as_expression" ||
            cur.type === "satisfies_expression"
        )
            cur = cur.namedChildren[0];
        else if (cur.type === "type_assertion") cur = cur.namedChildren[1];
        else break;
    }
    return cur;
}

/**
 * The names that a statement exports without defining them: `export { a as b }`, `export default a`, `module.exports =
 * { a }`.
 */
function* exportsOf(node) {
    if (node.type === "export_statement" && !specifierOf(node)) {
        const value = unwrapExpr(field(node, "value"));
        for (const one of named(findChild(node, "export_clause"))) {
            const name = field(one, "name")?.text;
            if (name)
                yield {
                    name,
                    as: field(one, "alias")?.text ?? name,
                    site: one,
                    isTypeOnly: isTypeStatement(node) || isTypeOnlySpecifier(one),
                };
        }
        if (value?.type === "identifier")
            yield { name: value.text, as: "default", site: node, isTypeOnly: isTypeStatement(node) };
        else if (value?.type === "object" && hasToken(node, "default")) {
            for (const one of value.namedChildren) {
                const { type, text } = field(one, "value") ?? one,
                    key = field(one, "key") ?? one;
                if (/^(?:shorthand_property_)?identifier$/.test(type))
                    yield {
                        name: text,
                        as: key.text.replace(/^['"]|['"]$/g, ""),
                        site: one,
                        isTypeOnly: isTypeStatement(node),
                    };
            }
        }
    } else if (node.type === "assignment_expression" && field(node, "left").text === WHOLE) {
        const value = unwrapExpr(field(node, "right"));
        if (value?.type === "identifier") yield { name: value.text, as: "default", site: node };
        for (const one of value?.type === "object" ? value.namedChildren : []) {
            const { type, text } = field(one, "value") ?? one,
                key = field(one, "key") ?? one;
            if (/^(?:shorthand_property_)?identifier$/.test(type))
                yield { name: text, as: key.text.replace(/^['"]|['"]$/g, ""), site: one };
        }
    }
}

const noteExport = (ctx, { name, as }) => (as === "default" ? ctx.defaultExportNames : ctx.exportedNames).add(name);

// ── Definitions ──────────────────────────────────────────────────────────────

/** The function in `() => …`, `(() => …) as Fn`, `memo(() => …)` or `forwardRef(…)`. */
function functionIn(value) {
    const inner = unwrapExpr(value);
    if (!inner || FUNCTION_VALUES.has(inner.type)) return inner;
    const callee = inner.type === "call_expression" ? field(inner, "function") : null;
    return /^(?:memo|forwardRef)$/.test((field(callee, "property") ?? callee)?.text)
        ? functionIn(argumentsOf(inner)[0])
        : null;
}

/** The names that a pattern such as `{ a, b: [c], ...d }` declares. */
function identifiersIn(pattern) {
    switch (pattern?.type) {
        case "identifier":
        case "shorthand_property_identifier_pattern":
            return [pattern];
        case "assignment_pattern":
        case "object_assignment_pattern":
            return identifiersIn(field(pattern, "left"));
        case "pair_pattern":
            return identifiersIn(field(pattern, "value"));
        case "object_pattern":
        case "array_pattern":
        case "rest_pattern":
            return pattern.namedChildren.flatMap(identifiersIn);
        default:
            return [];
    }
}

const isExportedVariable = (node, ctx) => {
    const parent = node.parent?.parent;
    const isAmbient = parent?.type === "ambient_declaration";
    const isExp =
        parent?.type === "export_statement" ||
        (isAmbient && (parent.parent?.type === "export_statement" || /\.d\.[cm]?ts$/i.test(ctx?.rel ?? "")));
    return isExp && !requiredBy(field(node, "value"));
};

const isExportedInScope = (name, ctx) =>
    ctx.enclosingKind === null
        ? ctx.exportedNames.has(name) || ctx.defaultExportNames.has(name)
        : ctx.enclosingKind === "module" && Boolean(ctx.nsExportedNames?.get(ctx.scope.join("."))?.has(name));

function describeVariable(node, ctx) {
    const target = field(node, "name"),
        value = field(node, "value"),
        name = target.text,
        run = functionIn(value);
    if (target.type !== "identifier") return null;
    if (run || value?.type === "class")
        return { name, kind: run ? "function" : "class", headerEnd: headerBefore(run ?? value, node), hashNode: node };
    const isNamed = !requiredBy(value) && isExportedInScope(name, ctx);
    return isNamed || isExportedVariable(node, ctx)
        ? {
              name,
              kind: kindOfValue(name),
              headerEnd: value?.startIndex ?? node.endIndex,
              hashNode: node,
              exported: true,
          }
        : null;
}

function describeField(node, ctx) {
    const name = field(node, "name")?.text,
        value = field(node, "value"),
        owner = ctx.enclosingClass;
    if (!name) return null;
    if (FUNCTION_VALUES.has(value?.type))
        return { name, kind: "method", headerEnd: headerBefore(value, node), hashNode: node };
    return owner && (value || field(node, "type"))
        ? { name, kind: "field", headerEnd: value?.startIndex ?? node.endIndex, hashNode: node, owner }
        : null;
}

/** `module.exports = function () {}`, `exports.run = …`, `User.prototype.save = …` */
function describeAssignment(node, ctx) {
    const left = field(node, "left"),
        right = field(node, "right"),
        headerEnd = headerBefore(right, node);
    if (left?.type !== "member_expression") return null;
    if (left.text === WHOLE) {
        const isClass = CLASSES.has(right.type);
        return isClass || FUNCTIONS.has(right.type)
            ? {
                  name: field(right, "name")?.text ?? "default",
                  kind: isClass ? "class" : "function",
                  headerEnd,
                  hashNode: node,
                  isDefaultExport: true,
              }
            : null;
    }
    const name = field(left, "property").text,
        object = field(left, "object").text,
        isExport = object === "exports" || object === WHOLE;
    if (name === "exports" || !NAME.test(name)) return null;
    const isInDefault = ctx.scope.length === 1 && ctx.scope[0] === "default" && /^[A-Z][\w$]*$/.test(object);
    if (
        /^(?:function|method)$/.test(ctx.enclosingKind) &&
        !isExport &&
        !isInDefault &&
        !/^this$|^(?:module\.)?exports\.|\.prototype$/.test(object)
    )
        return null;
    if (isExport && right.type === "class") return { name, kind: "class", headerEnd, hashNode: node, exported: true };
    if (!FUNCTION_VALUES.has(right.type)) {
        return isExport && ctx.enclosingKind === null && !requiredBy(right)
            ? { name, kind: kindOfValue(name), headerEnd: right.startIndex, hashNode: node, exported: true }
            : null;
    }
    const owner = isExport ? "" : object.replace(/^(?:module\.)?exports\.|\.prototype$/g, "");
    return {
        name,
        ...(isExport ? { exported: true } : {}),
        ...(/^(?!(?:this|exports|module)$)[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(owner)
            ? { idName: `${owner}.${name}`, owner, kind: "method" }
            : { kind: "function" }),
        headerEnd,
        hashNode: node,
    };
}

function describe(node, ctx) {
    const { type, parent } = node,
        isClass = CLASSES.has(type),
        name = field(node, "name")?.text;
    if (
        !name &&
        (isClass || FUNCTIONS.has(type)) &&
        parent.type === "export_statement" &&
        hasToken(parent, "default")
    ) {
        return {
            name: "default",
            kind: isClass ? "class" : "function",
            headerEnd: bodyStartOrEnd(node),
            hashNode: node,
        };
    }
    if (type === "variable_declarator") return describeVariable(node, ctx);
    if (type === "public_field_definition") return describeField(node, ctx);
    if (type === "assignment_expression") return describeAssignment(node, ctx);
    if (!KINDS[type] || !name || (type === "class" && ctx.definitions.byDeclaration.has(parent))) return null;
    if (
        type === "function_signature" &&
        !ctx.rel.endsWith(".d.ts") &&
        parent.type !== "ambient_declaration" &&
        ctx.enclosingKind !== "module"
    )
        return null;
    const body = field(node, "body") ?? (type === "type_alias_declaration" ? field(node, "value") : null);
    return {
        name,
        kind: KINDS[type],
        headerEnd: body?.startIndex ?? node.endIndex,
        hashNode: node,
        declaration: type.endsWith("_signature"),
    };
}

// ── Links between files ──────────────────────────────────────────────────────

/** `export { a } from "./x"`, `export * as x from "./x"` */
function emitExportFrom(node, specifier, ctx, edges) {
    const clause = findChild(node, "export_clause"),
        all = findChild(node, "namespace_export"),
        specifiers = named(clause),
        isTypeOnly = isTypeStatement(node);
    pushFileEdge(
        edges,
        ctx,
        "imports",
        {
            specifier,
            ...(isTypeOnly || (specifiers.length && specifiers.every(isTypeOnlySpecifier)) ? { typeOnly: true } : {}),
        },
        node,
    );
    for (const one of specifiers) {
        const localName = field(one, "name")?.text;
        if (localName)
            pushFileEdge(
                edges,
                ctx,
                "reexports",
                {
                    specifier,
                    exportedName: field(one, "alias")?.text ?? localName,
                    localName,
                    ...(localName === "default" ? { isDefault: true } : {}),
                    ...(isTypeOnly || isTypeOnlySpecifier(one) ? { typeOnly: true } : {}),
                },
                one,
            );
    }
    if (all || hasToken(node, "*"))
        pushFileEdge(
            edges,
            ctx,
            "reexports",
            {
                specifier,
                ...(all ? { exportedName: all.namedChildren[0].text } : {}),
                star: true,
                ...(isTypeOnly ? { typeOnly: true } : {}),
            },
            node,
        );
}

function emitSpecialStatementEdges(node, ctx, edges) {
    const isExport = node.type === "export_statement",
        specifier = isExport ? specifierOf(node) : null;
    if (specifier) emitExportFrom(node, specifier, ctx, edges);
    for (const one of isExport || ctx.enclosingKind === null ? exportsOf(node) : []) {
        const imported = ctx.importedSymbols.get(one.name);
        if (ctx.enclosingKind === null) noteExport(ctx, one);
        if (!imported) continue;
        const localName = imported.isDefault ? one.name : imported.name,
            typeOnly = imported.typeOnly || one.isTypeOnly;
        pushFileEdge(
            edges,
            ctx,
            "reexports",
            {
                specifier: imported.specifier,
                exportedName: one.as,
                localName,
                ...(imported.isNamespace ? { star: true } : {}),
                ...(imported.isDefault ? { isDefault: true } : {}),
                ...(typeOnly ? { typeOnly: true } : {}),
            },
            one.site,
        );
    }
    return isExport;
}

function emitLoad(node, ctx, edges) {
    const { site, specifier, refKind, ...prefix } = loadedBy(node) ?? {},
        { parent } = node;
    if (!refKind) return;
    if (!specifier) {
        pushFileEdge(edges, ctx, "dynamic_load", { ...prefix, refKind }, site);
        return;
    }
    pushFileEdge(edges, ctx, "imports", { specifier }, node);
    if (refKind !== "require")
        pushFileEdge(edges, ctx, "dynamic_load", { specifier, rawRef: specifier, refKind }, site);
    if (ctx.enclosingKind !== null) return;
    if (parent.type === "call_expression" && field(parent, "function") === node) {
        pushFileEdge(edges, ctx, "reexports", { specifier, star: true }, node);
        return;
    }
    const target =
        parent.type === "assignment_expression" && field(parent, "right") === node ? field(parent, "left").text : "";
    if (target === WHOLE) pushFileEdge(edges, ctx, "reexports", { specifier, star: true }, node);
    else if (/^exports\.[\w$]+$|^module\.exports\./.test(target))
        pushFileEdge(
            edges,
            ctx,
            "reexports",
            { specifier, exportedName: target.slice(target.lastIndexOf(".") + 1), star: true },
            node,
        );
}

/** `import.meta.glob("./pages/*.js")`, `require.context("./pages", true)` */
function emitGlob(node, ctx, edges) {
    const callee = calleeOf(node),
        isGlob = callee === "import.meta.glob",
        [first, isDeep] = argumentsOf(node);
    if (!isGlob && callee !== "require.context") return;
    for (const one of first?.type === "array" ? first.namedChildren : [first]) {
        const rawRef = stringIn(one),
            specifier = rawRef?.split(/[*?[\]{}]/)[0].replace(/\/+$/, "");
        if (!rawRef || rawRef.startsWith("!")) continue;
        if (isGlob && !/[*?[\]{}]/.test(rawRef)) {
            pushFileEdge(edges, ctx, "imports", { specifier: rawRef }, one);
            continue;
        }
        const isRecursive = isGlob ? rawRef.includes("**") : isDeep?.text === "true";
        if (specifier && specifier !== ".")
            pushFileEdge(
                edges,
                ctx,
                "asset_link",
                {
                    specifier,
                    rawRef,
                    refKind: isRecursive ? "dynamic_loader_recursive" : "dynamic_loader",
                    optionalAsset: true,
                },
                one,
            );
    }
}

const isWorker = (node) =>
    node?.type === "new_expression" && /^(?:Shared)?Worker$/.test(field(node, "constructor").text);

/** `new Worker("./job.js")`, `new URL("./logo.png", import.meta.url)` */
function emitNew(node, ctx, edges) {
    const [first] = argumentsOf(node),
        path = stringIn(first);
    if (isWorker(node)) {
        const url = isRelative(path) || path?.startsWith("/") ? { specifier: path, site: first } : relativeUrl(first);
        if (url) pushFileEdge(edges, ctx, "imports", { specifier: url.specifier }, url.site);
        return;
    }
    const url = relativeUrl(node),
        whole =
            node.parent.type === "member_expression" && field(node.parent, "property").text === "href"
                ? node.parent
                : node;
    const user = whole.parent.type === "arguments" ? whole.parent.parent : null;
    if (url && !isWorker(user) && calleeOf(user) !== "import")
        pushFileEdge(
            edges,
            ctx,
            "asset_link",
            { specifier: url.specifier, rawRef: url.specifier, refKind: "meta_url_ref", optionalAsset: true },
            url.site,
        );
}

/** `/// <reference path="./types.d.ts" />` in the comments at the top. */
function emitReferences(root, ctx, edges) {
    for (const { type, text, startPosition } of root.children) {
        if (type !== "comment") break;
        const [, kind, specifier] =
            /^\/\/\/\s*<reference\s+(path|types)\s*=\s*["']([^"']+)["']\s*\/>/i.exec(text) ?? [];
        if (specifier)
            pushFileEdge(
                edges,
                ctx,
                "imports",
                {
                    specifier: specifier.trim(),
                    typeOnly: true,
                    ...(kind.toLowerCase() === "types" ? { optionalSubmodule: true } : {}),
                },
                startPosition.row + 1,
            );
    }
}

export const tsJsSpec = {
    callTypes: new Set(["call_expression", "new_expression"]),
    isTypeDecl: (kind) => kind === "class" || kind === "interface",
    isDefaultExportNode: tsDefaultExported,
    describe,
    collectImportedSymbols,
    emitFileExtras(root, ctx, edges) {
        ctx.nsExportedNames = new Map();
        const scanExports = (container, nsPath) => {
            for (const node of container.namedChildren) {
                const stmt = node.type === "expression_statement" ? node.namedChildren[0] : node;
                for (const one of exportsOf(stmt)) {
                    if (nsPath) {
                        let set = ctx.nsExportedNames.get(nsPath);
                        if (!set) ctx.nsExportedNames.set(nsPath, (set = new Set()));
                        set.add(one.name);
                    } else noteExport(ctx, one);
                }
                const decl = stmt.type === "export_statement" ? field(stmt, "declaration") : stmt;
                if (decl?.type === "internal_module" || decl?.type === "module") {
                    const name = field(decl, "name")?.text,
                        body = field(decl, "body");
                    if (name && body) scanExports(body, nsPath ? `${nsPath}.${name}` : name);
                }
            }
        };
        scanExports(root, "");
        emitReferences(root, ctx, edges);
    },
    /** `export const { a, b } = make()` and `const { a, b } = make(); export { a, b }` define each exported name. */
    handleCustomWalk(node, ctx, out, edges, minted) {
        const target = node.type === "variable_declarator" ? field(node, "name") : null,
            value = field(node, "value");
        if (!/^(?:object|array)_pattern$/.test(target?.type)) return false;
        const isInlineExport = isExportedVariable(node, ctx);
        const names = identifiersIn(target);
        const isSeparateExport =
            !isInlineExport && !requiredBy(value) && names.some((id) => isExportedInScope(id.text, ctx));
        if (!isInlineExport && !isSeparateExport) return false;
        const bodyHash = contentHash(node.text);
        for (const nameNode of names) {
            const name = nameNode.text;
            if (!isInlineExport && !isExportedInScope(name, ctx)) continue;
            pushSyntheticNode(out, edges, minted, ctx, {
                name,
                nameNode,
                kind: kindOfValue(name),
                node,
                signature: name,
                exported: true,
                bodyHash,
            });
        }
        if (value) ctx.walkFn(value, ctx, out, edges, minted);
        return true;
    },
    isImport: ({ type }) => type === "import_statement" || type === "import_alias",
    emitImportEdges(node, ctx, edges) {
        const specifier = specifierOf(node);
        if (specifier)
            pushFileEdge(
                edges,
                ctx,
                "imports",
                { specifier, ...(isTypeOnlyImport(node) ? { typeOnly: true } : {}) },
                node,
            );
    },
    emitSpecialStatementEdges,
    onCallNode(node, ctx, edges) {
        if (node.type === "new_expression") {
            emitNew(node, ctx, edges);
            return;
        }
        emitLoad(node, ctx, edges);
        emitGlob(node, ctx, edges);
    },
};
