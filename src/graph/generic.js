/** Extraction for the languages whose definitions a query in `queries/` lists, or that `DEFINITIONS` below reads. */
import { readFileSync } from "node:fs";
import { extractRustImports } from "./breadth/rust.js";
import {
    classifyCCppFnNode,
    cppEnclosingOwner,
    extractIncludes,
    isCppHeader,
    isForwardTypedef,
} from "./breadth/cpp.js";
import { extractImports } from "./breadth/imports.js";
import { defScope, enclosingDef, extractLeadingSummary, fileNode, KIND } from "./extract/ast.js";
import { childText, descendants, findChild, findDescendant, unquote, walkAst } from "./extract/lang-helpers.js";
import { isExported } from "./extract/visibility.js";
import { compileQuery, grammarOf, parsePlain } from "./grammars.js";
import { genericLangOf } from "../util/languages.js";
import { extractLuau } from "./luau/extract-calls.js";
import { normalizeLuauForParse } from "./luau/normalize.js";
import { formatParseTimeoutWarning } from "./parse-timeout.js";
import { Definitions, readUses } from "./types/collect.js";
import { nameIn } from "./types/c.js";
import { calledName, definedBy } from "./types/elixir.js";
import { TYPE_LANGUAGES } from "./types/languages.js";
import { field, named } from "./types/nodes.js";
import { parseMacroCalls } from "./types/rust.js";
import { contentHash, mintId } from "../util/id.js";

/** The syntax tree of a file in one of these languages, or null. */
export function genericTree(path, source) {
    const { name } = genericLangOf(path) ?? {},
        grammar = grammarOf(name),
        parse = (text) => parsePlain(grammar, text, { name });
    return !grammar
        ? null
        : name === "rust"
          ? parseMacroCalls(parse, source)
          : parse(name === "luau" ? normalizeLuauForParse(source) : source);
}

const QUERIES = new Map();

/**
 * The query that lists the definitions of a language. To compile one takes up to 60 ms, so only a file that needs it
 * does that.
 */
function queryOf(name) {
    if (!QUERIES.has(name))
        QUERIES.set(
            name,
            compileQuery(grammarOf(name), readFileSync(new URL(`queries/${name}.scm`, import.meta.url), "utf8")),
        );
    return QUERIES.get(name);
}

// ── What a definition belongs to ─────────────────────────────────────────────

const C_LANGS = new Set(["c", "cpp", "cuda"]);
const MEMBER_KINDS = new Set(["function", "method", "property", "variable", "constant"]);
const FUNCTION =
    /^(?:function_(?:item|body|definition|declaration|signature)|method(?:_declaration|_definition)?|singleton_method|lambda_expression)$/;
const name = (node) => field(node, "name")?.text.trim();
const firstName = (node) => childText(node, "identifier");

/** The containers of a language, and how each gives its name where that is not in the field `name`. */
const OWNERS = {
    c_sharp: [/^(?:class|struct|record|interface)_declaration$/],
    dart: [/^(?:class_definition|(?:enum|extension|mixin)_declaration)$/, (node) => name(node) ?? firstName(node)],
    elixir: [
        /^call$/,
        (node) =>
            /^def(?:module|protocol|impl)$/.test(calledName(node))
                ? findDescendant(findChild(node, "arguments"), "alias")?.text
                : undefined,
    ],
    objc: [/^(?:class_interface|class_implementation|protocol_declaration)$/, firstName],
    ocaml: [
        /^class(?:_type)?_binding$/,
        (node) => (findDescendant(node, "class_name") ?? findDescendant(node, "class_type_name")).text,
    ],
    proto: [/^service$/, (node) => findDescendant(node, "service_name")?.text],
    // `class << User` adds to the class that it names, and `class << self` to the one around it.
    ruby: [
        /^(?:class|module|singleton_class)$/,
        (node) => /(?:^|::)(\p{Lu}[\p{L}\w]*)$/u.exec((field(node, "name") ?? field(node, "value"))?.text)?.[1],
    ],
    rust: [
        /^(?:impl|trait)_item$/,
        (node) => name(node) ?? findDescendant(field(node, "type"), "type_identifier", "primitive_type")?.text,
    ],
    scala: [/^(?:class|object|trait|enum)_definition$/],
    solidity: [/^(?:contract|interface|library)_declaration$/],
    zig: [
        /^(?:struct|enum|union)_declaration$/,
        (node) => (node.parent.type === "variable_declaration" ? firstName(node.parent) : null),
    ],
};
OWNERS.ocaml_interface = OWNERS.ocaml;

function ownerOf(language, kind, node, whole) {
    if (!MEMBER_KINDS.has(kind) && !(language === "rust" && kind === "type")) return null;
    if (language === "cpp" || language === "cuda") return cppEnclosingOwner(node, whole);
    const [containers, nameOf = name] = OWNERS[language] ?? [];
    for (let around = containers && node.parent; around && !FUNCTION.test(around.type); around = around.parent) {
        const owner = containers.test(around.type) ? nameOf(around) : undefined;
        if (owner !== undefined) return owner;
    }
    return null;
}

const CONTAINER_KINDS = new Set(["class", "struct", "interface", "enum", "module"]);
const containerAt = (defs, at) =>
    enclosingDef(
        defs.filter(({ kind }) => CONTAINER_KINDS.has(kind)),
        at,
    );

// ── Uses, for the languages without types ────────────────────────────────────

const BASH_BUILTINS = new Set([
    ".",
    "source",
    "echo",
    "printf",
    "exit",
    "return",
    "set",
    "unset",
    "cd",
    "pwd",
    "export",
    "local",
    "declare",
    "readonly",
    "typeset",
    "test",
    "[",
    "[[",
    "true",
    "false",
    "shift",
    "eval",
    "exec",
    "trap",
    "wait",
    "read",
    "command",
    "builtin",
    "type",
    "hash",
]);

/** Around a called name: the node that puts something in front of it, and the field that holds that. */
const QUALIFIERS = {
    clojure: ["sym_lit", "namespace"],
    dart: ["unconditional_assignable_selector"],
    gleam: ["field_access", "record"],
    haskell: ["qualified", "module"],
    lua: ["index_expression", "table"],
    objc: ["message_expression", "receiver"],
    ocaml: ["value_path"],
    ocaml_interface: ["value_path"],
    scala: ["field_expression", "value"],
    solidity: ["member_expression", "object"],
    zig: ["field_expression"],
};
const MODULE = /^(?:sym_ns|module|module_path)$/;

/**
 * `Repo` in `Repo.save()`, with the module that it stands for. In `repo.save()` and `all().save()`, `isValue` says that
 * its type is unknown.
 */
function qualifierOf(language, called, aliases) {
    const [type, key] = QUALIFIERS[language] ?? [],
        { parent } = called;
    const before =
        !type || !parent.type.endsWith(type)
            ? null
            : language === "dart"
              ? parent.parent.previousNamedSibling
              : key
                ? field(parent, key)
                : parent.namedChildren[0];
    const qualifier = before?.text.trim();
    if (!before || before === called || /^(?:self|super|this)$/.test(qualifier)) return {};
    const isValue = !MODULE.test(before.type) && !/(?:^|\.)\p{Lu}[\p{L}\w]*$/u.test(qualifier);
    if (before.type !== "identifier" && !MODULE.test(before.type)) return { isValue };
    return { qualifier, isValue, ...(aliases.has(qualifier) ? { viaAlias: aliases.get(qualifier) } : {}) };
}

/** The parents that a node names, by how they relate. */
const PARENTS = {
    solidity: (node) =>
        node.type === "inheritance_specifier" ? [["extends", [findDescendant(node, "identifier")]]] : [],
    objc: (node) =>
        node.type === "class_interface"
            ? [
                  ["extends", [field(node, "superclass")]],
                  ["implements", descendants(findChild(node, "parameterized_arguments"), "identifier")],
              ]
            : [],
    scala: (node) =>
        node.type === "extends_clause"
            ? [
                  [
                      "extends",
                      node.namedChildren
                          .filter(({ type }) => /^(?:type_identifier|generic_type)$/.test(type))
                          .map((one) => findDescendant(one, "type_identifier")),
                  ],
              ]
            : [],
    dart: (node) =>
        /^(?:superclass|interfaces|mixins)$/.test(node.type)
            ? [[node.type === "superclass" ? "extends" : "implements", descendants(node, "type_identifier")]]
            : [],
    graphql: (node) => (node.type === "implements_interfaces" ? [["implements", descendants(node, "named_type")]] : []),
};

/** The definitions of a language without a query. */
const DEFINITIONS = {
    elixir(node, define) {
        const [kind, name] = definedBy(node);
        if (name) define(name.text, kind, node, ownerOf("elixir", kind, node, node), { nameNode: name });
    },
};

// ── Definitions that a query can't name ──────────────────────────────────────

const HCL_KINDS = { module: "module", variable: "variable", output: "constant" };

const MORE_DEFINITIONS = {
    /** `struct Options: crate::Bits { const TABLES = 1; }`, `lazy_static!`, `thread_local!` in macros. */
    rust(node, define) {
        if (node.type !== "macro_invocation") return;
        const body = node.children.at(-1);
        if (!body || body.type !== "token_tree") return;
        const toks = body.children;
        const pubStart = (idx) => {
            if (toks[idx - 1]?.type === "pub") return toks[idx - 1];
            if (toks[idx - 1]?.type === "token_tree" && toks[idx - 2]?.type === "pub") return toks[idx - 2];
            return null;
        };
        for (let i = 0; i < toks.length; i++) {
            const tok = toks[i];
            if (tok.type === "struct" && toks[i + 1]?.type === "identifier" && toks[i + 2]?.type === ":") {
                let j = i + 3;
                while (j < toks.length && toks[j].type !== "token_tree" && toks[j].type !== ";") j++;
                const structBody = toks[j];
                if (structBody?.type === "token_tree" && structBody.text.startsWith("{")) {
                    const name = toks[i + 1],
                        pub = pubStart(i);
                    define(
                        name.text,
                        "struct",
                        Object.create(pub ?? tok, { endIndex: { value: structBody.endIndex } }),
                        null,
                        { nameNode: name, ...(pub ? { exported: true } : {}) },
                    );
                    structBody.children.forEach((one, at, { [at + 1]: constant }) => {
                        if (one.type === "const" && constant?.type === "identifier")
                            define(constant.text, "constant", one, name.text, {
                                nameNode: constant,
                                ...(pub ? { exported: true } : {}),
                            });
                    });
                }
            } else if (tok.type === "static") {
                const isRef = toks[i + 1]?.text === "ref",
                    name = toks[isRef ? i + 2 : i + 1],
                    colon = toks[isRef ? i + 3 : i + 2];
                if (name?.type === "identifier" && colon?.type === ":") {
                    let end = isRef ? i + 4 : i + 3;
                    while (end < toks.length && toks[end].type !== ";") end++;
                    const endTok = toks[Math.min(end, toks.length - 1)],
                        pub = pubStart(i);
                    define(
                        name.text,
                        "constant",
                        Object.create(pub ?? tok, { endIndex: { value: endTok.endIndex } }),
                        null,
                        { nameNode: name, ...(pub ? { exported: true } : {}) },
                    );
                }
            }
        }
    },
    /** `resource "aws_s3_bucket" "logs" {}`, `variable "region" {}`, `locals { name = 1 }` */
    hcl(node, define) {
        if (node.type !== "block") return;
        const [{ text: type }, ...labels] = node.namedChildren,
            [first, second] = labels.filter((one) => one.type === "string_lit").map((one) => unquote(one.text));
        if (HCL_KINDS[type] && first) define(first, HCL_KINDS[type], node);
        else if ((type === "resource" || type === "data") && second)
            define(`${first}.${second}`, "struct", node, first);
        else if (type === "locals")
            for (const one of named(findChild(node, "body")))
                if (one.type === "attribute") define(one.namedChildren[0].text, "variable", one);
    },
    solidity(node, define, defs) {
        if (node.type === "constructor_definition")
            define("constructor", "method", node, containerAt(defs, node.startIndex)?.name);
    },
    /** The struct that a module defines has no name of its own. */
    elixir(node, define, defs) {
        const [, kind] = /^def(struct|exception)$/.exec(node.type === "call" ? calledName(node) : "") ?? [];
        if (kind) define(kind, "struct", node, containerAt(defs, node.startIndex)?.name);
    },
    /** `attr_reader :name` defines the method `name`, and `attr_writer :name` only `name=`. */
    ruby(node, define) {
        const [, kind] =
            /^attr_(accessor|reader|writer)$/.exec(node.type === "call" ? field(node, "method")?.text : "") ?? [];
        for (const symbol of kind ? descendants(field(node, "arguments"), "simple_symbol") : [])
            define(
                symbol.text.slice(1) + (kind === "writer" ? "=" : ""),
                "property",
                symbol,
                ownerOf("ruby", "property", node),
            );
    },
};

// ── A file ───────────────────────────────────────────────────────────────────

const IS_HEADER = /\.(?:h|hh|hpp|hxx|h\+\+|cuh)$/i;
const nodeOf = (captures, name) => captures.find((one) => one.name === name)?.node;

/** Defines what a match of the query names. */
function defineMatch(captures, language, rel, define) {
    const match = captures.find((one) => one.name.startsWith("definition.")),
        name = nodeOf(captures, "name");
    // `row_t` in `typedef float row_t[4];`.
    const nameNode = name?.fieldName === "declarator" && C_LANGS.has(language) ? nameIn(name) : name;
    if (!match || !nameNode) return;
    const { node } = match,
        kind = KIND[match.name.slice("definition.".length)],
        isFunction = kind === "function" || kind === "method";
    const role = C_LANGS.has(language) && isFunction ? classifyCCppFnNode(node) : "def";
    if (role === null || (role === "proto" && !IS_HEADER.test(rel))) return;
    const whole = defScope(node, language),
        declaration =
            role !== "def" ||
            (node.type === "method_declaration" && language === "objc") ||
            (kind === "type" && isForwardTypedef(node));
    define(nameNode.text, kind, whole, ownerOf(language, kind, node, whole), { declaration, nameNode });
}

/** The calls and references of a language without types, by name. */
function emitUses(root, language, rel, defs, aliases, edges) {
    const seen = new Set(
        root.matches
            .flatMap((captures) =>
                captures.some((one) => one.name.startsWith("definition."))
                    ? captures
                    : captures.filter((one) => one.name === "ignore"),
            )
            .map((one) => one.node),
    );
    const emit = (at, relation, target, { line = target.startPosition.row + 1, isFileLevel = true, ...more } = {}) => {
        if (at || isFileLevel)
            edges.push({ source: at?.id ?? rel, relation, file: rel, name: target.text.trim(), line, ...more });
    };
    for (const relation of ["calls", "references"]) {
        for (const captures of root.matches) {
            const kind = captures.find((one) => one.name.startsWith("reference."))?.name,
                name = nodeOf(captures, "name"),
                isCall = kind === "reference.call";
            if (
                !kind ||
                !name ||
                isCall !== (relation === "calls") ||
                seen.has(name) ||
                (language === "bash" && BASH_BUILTINS.has(name.text))
            )
                continue;
            emit(
                enclosingDef(defs, name.startIndex),
                relation,
                name,
                isCall ? qualifierOf(language, name, aliases) : { isFileLevel: false },
            );
        }
    }
    const parentsOf = PARENTS[language];
    if (parentsOf)
        walkAst(root, (node) => {
            for (const [relation, parents] of parentsOf(node))
                for (const parent of parents)
                    if (parent)
                        emit(containerAt(defs, node.startIndex), relation, parent, {
                            line: node.startPosition.row + 1,
                        });
        });
}

function importsOf(root, language, source, rel, edges) {
    if (C_LANGS.has(language) || language === "objc") return extractIncludes(root, rel, edges);
    if (language === "rust") return extractRustImports(root, rel, edges);
    return extractImports(language, root, source, rel, edges);
}

export function extractGeneric(rel, source, language = genericLangOf(rel)?.name, options = null) {
    const asLuau = () =>
        extractLuau(rel, source, grammarOf("luau"), grammarOf("luau") && queryOf("luau"), options ?? {});
    if (language === "luau") return asLuau();
    if (language === "lua" && options?.luauMode && grammarOf("luau")) {
        const result = asLuau();
        result.nodes[0].luauMode = true;
        return result;
    }
    if (language === "c" && grammarOf("cpp") && isCppHeader(rel, source)) language = "cpp";
    const lines = source.split("\n"),
        edges = [],
        failure = {},
        grammar = grammarOf(language);
    const nodes = [fileNode(rel, source)];
    const parse = (text) =>
        parsePlain(grammar, text, { query: DEFINITIONS[language] ? null : queryOf(language), failure, name: language });
    const root = !grammar ? null : language === "rust" ? parseMacroCalls(parse, source) : parse(source);
    const warning = failure.timeoutMs
        ? formatParseTimeoutWarning(rel, failure.timeoutMs)
        : failure.error
          ? `${rel}: ${failure.error}`
          : null;
    if (warning || !root) return { nodes, rawEdges: edges, ...(warning ? { warning } : {}) };
    options?.onTree?.(root);

    const types = TYPE_LANGUAGES[language],
        definitions = new Definitions(rel),
        defs = [],
        ids = new Set([rel]),
        starts = new Set();
    const define = (name, kind, whole, owner, { declaration, nameNode, exported } = {}) => {
        if (starts.has(whole.startIndex)) return;
        starts.add(whole.startIndex);
        const id = mintId(`${rel}#${owner ? `${owner}.${name}` : name}`, ids),
            row = whole.startPosition.row,
            body = source.slice(whole.startIndex, whole.endIndex);
        nodes.push({
            id,
            name,
            kind: owner && kind === "function" ? "method" : kind,
            path: rel,
            span: `L${row + 1}-L${whole.endPosition.row + 1}`,
            signature: lines[row].trim().replace(/\s*\{?\s*$/, "") || null,
            exported: exported ?? isExported(language, whole, name),
            body_hash: contentHash(body),
            summary: extractLeadingSummary(lines, row, body, language),
            ...(owner ? { owner } : {}),
            ...(declaration ? { declaration: true } : {}),
        });
        definitions.add(id, whole, nameNode);
        defs.push({ id, startIndex: whole.startIndex, endIndex: whole.endIndex, name, kind });
    };
    const aliases = importsOf(root, language, source, rel, edges) ?? new Map(),
        defineMore = MORE_DEFINITIONS[language];
    if (DEFINITIONS[language]) walkAst(root, (node) => DEFINITIONS[language](node, define));
    else for (const captures of root.matches) defineMatch(captures, language, rel, define);
    if (defineMore) walkAst(root, (node) => defineMore(node, define, defs));
    if (types) {
        const { edge, ...rest } = readUses(root, language, types, definitions, new Map());
        return { nodes, rawEdges: [...edges, edge], ...rest };
    }
    emitUses(root, language, rel, defs, aliases, edges);
    return { nodes, rawEdges: edges };
}
