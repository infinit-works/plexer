/**
 * The modules that a file of a smaller language names. Each rule returns what a node imports: a name, several, or
 * nothing.
 */
import { childText, findChild, findDescendant, unquote, walkAst } from "../extract/lang-helpers.js";
import { field, named } from "../types/nodes.js";
import { calledName, modulesIn } from "../types/elixir.js";

const textIn = (node, type) => findDescendant(node, type)?.text.trim();
const IS_LOCAL = /^\.\.?\//;

/** `import App.Db as Db`. `lastPart` is the name without `as`. */
const aliasedImport = (lastPart) => (node, alias) => {
    const module = node.type === "import" ? field(node, "module").text.trim() : null;
    if (module) alias(field(node, "alias")?.text.trim() ?? lastPart?.(module), module);
    return module;
};

// ── Clojure ──────────────────────────────────────────────────────────────────

const symbolIn = (node) => (node?.type === "sym_lit" ? field(node, "name").text : null);

/** `app.db`, `[app.db :as db :refer [find]]` or `[app [db :as db] log]` */
function clojureModules(node, prefix, alias) {
    const isList = /^(?:vec|list)_lit$/.test(node.type),
        name = symbolIn(isList ? node.namedChildren[0] : node),
        parts = named(node).slice(1),
        inside = [];
    if (!name) return [];
    const module = prefix + name;
    for (let i = 0; isList && i < parts.length; i++) {
        if (parts[i].type !== "kwd_lit")
            inside.push(...(parts[i].type === "sym_lit" ? [] : clojureModules(parts[i], `${module}.`, alias)));
        else if (field(parts[i++], "name").text === "as") alias(symbolIn(parts[i]), module);
    }
    return inside.length ? inside : [module];
}

// ── Shell ────────────────────────────────────────────────────────────────────

/** `"$SCRIPT_DIR/lib.sh"` is a file beside the script. */
const shellPath = (text) =>
    unquote(text)
        .replace(
            /^\$(?:\{(?:SCRIPT_DIR|BASE_DIR|DIR|HERE|ROOT|PWD|BASH_SOURCE[^}]*)\}|(?:SCRIPT_DIR|BASE_DIR|DIR|HERE|ROOT|PWD))\//,
            "./",
        )
        .trim();
const IS_SCRIPT = /\.(?:sh|bash|zsh)$/i;

const SYSTEM_NAMESPACE =
    /^(?:System|Microsoft\.(?:AspNetCore|CSharp|Data|EntityFrameworkCore|Extensions|Identity|VisualBasic|Win32))(?:\.|$)/;

const RULES = {
    ruby(node) {
        const [, how] =
            /^(require|require_relative|load|autoload)$/.exec(
                node.type === "call" ? field(node, "method")?.text : "",
            ) ?? [];
        const argument = how && named(field(node, "arguments"))[how === "autoload" ? 1 : 0],
            path = argument?.type === "string" ? textIn(argument, "string_content") : null;
        return path && how === "require_relative" && !path.startsWith(".") ? `./${path}` : path;
    },
    c_sharp(node) {
        const target = node.type === "using_directive" ? node.namedChildren.at(-1).text : null;
        return target && !SYSTEM_NAMESPACE.test(target) ? target : null;
    },
    elixir: (node) =>
        node.type === "call" && /^(?:alias|import|require|use)$/.test(calledName(node)) ? [...modulesIn(node)] : null,
    ocaml(node, alias) {
        if (node.type === "open_module" || node.type === "include_module") return field(node, "module")?.text.trim();
        const module = node.type === "module_binding" ? field(node, "body") : null;
        if (module?.type === "module_path") alias(textIn(node, "module_name"), module.text.trim());
    },
    scala(node, alias) {
        if (node.type !== "import_declaration") return null;
        const parts = node.namedChildren.filter(({ type }) => type === "identifier" || type === "stable_identifier"),
            from = parts.map(({ text }) => text).join("."),
            names = findChild(node, "namespace_selectors");
        return names
            ? names.namedChildren.map((one) => {
                  const name = field(one, "name")?.text ?? one.text;
                  if (field(one, "alias")) alias(field(one, "alias").text, `${from}.${name}`);
                  return one.type === "namespace_wildcard" ? from : `${from}.${name}`;
              })
            : from;
    },
    dart(node, alias) {
        const path = /^(?:import_or_export|part_directive)$/.test(node.type)
            ? unquote(textIn(node, "string_literal") ?? "")
            : null;
        if (!path || path.startsWith("dart:")) return null;
        alias(childText(node, "identifier"), path);
        return path;
    },
    lua(node, alias) {
        if (node.type !== "function_call") return null;
        const [first, second, third] = named(field(node, "arguments")),
            called = field(node, "name").text,
            isLoader = (name) => name === "require" || name === "dofile";
        const path = isLoader(called)
            ? first
            : !isLoader(first?.text)
              ? null
              : called === "pcall"
                ? second
                : called === "xpcall"
                  ? third
                  : null;
        const module = path?.type === "string" ? textIn(path, "string_content") : null,
            parent = node.parent.parent; // `util = require("app.util")`
        if (module && path === first && parent?.type === "assignment_statement")
            alias(findChild(parent, "variable_list").text, module);
        return module;
    },
    clojure(node, alias) {
        if (node.type !== "list_lit" || symbolIn(node.namedChildren[0]) !== "ns") return null;
        const lists = node.namedChildren.filter(
            (list) =>
                list.type === "list_lit" &&
                /^:(?:require|require-macros|use|import)$/.test(list.namedChildren[0]?.text),
        );
        return lists.flatMap((list) => list.namedChildren.slice(1).flatMap((one) => clojureModules(one, "", alias)));
    },
    nix(node) {
        if (node.type !== "apply_expression") return null;
        const called = field(node, "function"),
            argument = field(node, "argument"),
            path = argument.type === "parenthesized_expression" ? argument.namedChildren[0] : argument;
        return path?.type === "path_expression" &&
            /^(?:variable|select)_expression$/.test(called.type) &&
            /(?:^|\.)(?:import|callPackage)$/.test(called.text)
            ? path.text
            : null;
    },
    solidity: (node) => (node.type === "import_directive" ? unquote(field(node, "source")?.text ?? "") : null),
    zig(node, alias) {
        const path =
            node.type === "builtin_function" && childText(node, "builtin_identifier") === "@import"
                ? textIn(node, "string_content")
                : null;
        if (!path || /^(?:std|builtin|root)$/.test(path)) return null;
        let holder = node.parent;
        while (holder && holder.type !== "variable_declaration") holder = holder.parent;
        alias(childText(holder, "identifier"), path);
        return path;
    },
    bash(node) {
        if (node.type !== "command") return null;
        const name = field(node, "name")?.text.trim() ?? "",
            own = shellPath(name),
            argument = node.namedChildren.find(({ type, text }) => type !== "command_name" && !text.startsWith("-"));
        if (IS_LOCAL.test(own) && IS_SCRIPT.test(own)) return own;
        const isSource = name === "source" || name === ".",
            path =
                argument && (isSource || /^(?:ba|z)?sh$/.test(name))
                    ? shellPath(textIn(argument, "string_content") ?? argument.text)
                    : "";
        return isSource || IS_LOCAL.test(path) || IS_SCRIPT.test(path) ? path : null;
    },
    hcl(node) {
        const [kind] = node.type === "block" ? node.namedChildren : [];
        const source =
            kind?.text === "module"
                ? findChild(node, "body")?.namedChildren.find(
                      (one) => one.type === "attribute" && one.namedChildren[0]?.text === "source",
                  )
                : null;
        return source ? textIn(source, "template_literal") : null;
    },
    proto: (node) => (node.type === "import" ? unquote(field(node, "path")?.text ?? "") : null),
    haskell: aliasedImport(),
    gleam: aliasedImport((module) => module.split("/").pop()),
};
RULES.ocaml_interface = RULES.ocaml;

/** Imports that the grammar takes for comments or errors. */
const LINE_RULES = {
    sql: /^\s*(?:\\ir?|SOURCE)\s+['"]?([^\s'";]+)/i,
    graphql: /^\s*#\s*import\s+(?:.*?\s+from\s+)?['"]([^'"]+)['"]/,
};

/** `file("${path.module}/user-data.sh")` in Terraform. */
function readFile(node) {
    const called = node.type === "function_call" ? node.namedChildren[0]?.text : null;
    if (!/^(?:file|templatefile|fileset)$/.test(called)) return null;
    const text = findDescendant(node, "function_arguments")?.namedChildren[0]?.text ?? "",
        path = unquote(text).replace(/^\$\{path\.(?:module|root)\}\//, "./");
    return text.startsWith('"') && path && !path.includes("${")
        ? { specifier: path, rawRef: path, refKind: `hcl_${called}`, optionalAsset: true }
        : null;
}

/** Adds the imports of a file to `edges`, and returns what its own names for modules stand for. */
export function extractImports(language, root, source, rel, edges) {
    const aliases = new Map(),
        seen = new Set(),
        rule = RULES[language],
        lines = LINE_RULES[language];
    const push = (specifier, line) => {
        if (!specifier || seen.has(specifier)) return;
        seen.add(specifier);
        edges.push({ source: rel, relation: "imports", specifier, file: rel, line });
    };
    const alias = (name, module) => {
        if (name) aliases.set(name, module);
    };
    if (rule)
        walkAst(root, (node) => {
            const imported = rule(node, alias);
            for (const specifier of Array.isArray(imported) ? imported : imported ? [imported] : [])
                push(specifier, node.startPosition.row + 1);
            const asset = language === "hcl" ? readFile(node) : null;
            if (asset)
                edges.push({
                    source: rel,
                    relation: "asset_link",
                    ...asset,
                    file: rel,
                    line: node.startPosition.row + 1,
                });
        });
    if (lines) source.split("\n").forEach((line, i) => push(lines.exec(line)?.[1], i + 1));
    return aliases;
}
