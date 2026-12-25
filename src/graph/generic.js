import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { contentHash, mintId } from "../util/id.js";
import { defScope, enclosingDef, extractLeadingSummary, KIND } from "./extract/ast.js";
import { extractLuau } from "./luau/extract-calls.js";
import { formatParseTimeoutWarning, parseTreeWithTimeout } from "./parse-timeout.js";
import { parserFor, parseSyntax } from "./syntax-tree.js";
import { genericExported } from "./extract/visibility.js";
import { GENERIC_LANGS, genericExtensions, genericLangOf } from "./languages.js";
import { BREADTH_UNQUOTE, collectBreadthDesc, enclosingContainerDef, firstBreadthDesc, pushHeritageEdge, walkBreadth } from "./breadth/shared.js";
import { extractRustImports } from "./breadth/rust.js";
import { collectTypes, Definitions } from "./types/collect.js";
import { TYPE_LANGUAGES } from "./types/languages.js";
import { parseMacroCalls } from "./types/rust.js";
import { classifyCCppFnNode, cppEnclosingOwner, createCppCallResolver, createCppExtractorContext, extractCppExtras, extractIncludes } from "./breadth/cpp.js";
import { createCSharpCallResolver, createCSharpExtractorContext, extractCSharpExtras, extractCSharpImports } from "./breadth/csharp.js";
import { collectRubyVisibility, createRubyCallResolver, createRubyExtractorContext, extractRubyExtras, extractRubyImports, rubyNodeConstName } from "./breadth/ruby.js";
import { extractElixirExtras, extractElixirImports } from "./breadth/elixir.js";

export { GENERIC_LANGS, genericExtensions, genericLangOf };

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const QUERY_DIRS = [join(HERE, "queries"), join(HERE, "..", "..", "src", "graph", "queries")];
const loaded = new Map(), KIND_BY_NODE_TYPE = new Map();
const failedWasm = new Set(), warnedQueries = new Set();
let tsMod = null, initPromise = null;

async function ensureWasmInit() {
    if (!tsMod) tsMod = await import("web-tree-sitter");
    if (!initPromise) {
        initPromise = tsMod.Parser.init().catch((err) => { initPromise = null; throw err; });
    }
    await initPromise;
}

function requireWasm(wasm) {
    try { return readFileSync(join(HERE, "..", "..", "grammars", `tree-sitter-${wasm}.wasm`)); } catch { /* fallback */ }
    try { return readFileSync(require.resolve(`tree-sitter-wasm/${wasm}/tree-sitter-${wasm}.wasm`)); } catch { return null; }
}

const STRIP_PRED_RE = /\(#(?:strip!|set!|set-adjacent!|select-adjacent!|make-range!|offset!|gsub!)\b/g;

function stripQueryPredicates(scm) {
    let out = "", cursor = 0;
    STRIP_PRED_RE.lastIndex = 0;
    let m;
    while ((m = STRIP_PRED_RE.exec(scm)) !== null) {
        if (m.index < cursor) continue;
        let depth = 1, i = m.index + m[0].length;
        while (i < scm.length && depth > 0) {
            if (scm[i] === '"') {
                for (i++; i < scm.length; i++) {
                    if (scm[i] === "\\") { i++; continue; }
                    if (scm[i] === '"') break;
                }
            } else if (scm[i] === "(") depth++;
            else if (scm[i] === ")") depth--;
            i++;
        }
        if (depth === 0) {
            out += scm.slice(cursor, m.index);
            cursor = i;
            STRIP_PRED_RE.lastIndex = i;
        }
    }
    return cursor === 0 ? scm : out + scm.slice(cursor);
}

function loadQuery(name) {
    for (const dir of QUERY_DIRS) {
        try {
            return stripQueryPredicates(readFileSync(join(dir, `${name}.scm`), "utf8"));
        } catch { /* next dir */ }
    }
    return null;
}

export async function loadWasmLanguage(wasm) {
    if (failedWasm.has(wasm)) return null;
    await ensureWasmInit();
    const bytes = requireWasm(wasm);
    if (!bytes) { failedWasm.add(wasm); return null; }
    try { return await tsMod.Language.load(bytes); }
    catch (err) {
        if (err instanceof Error) { failedWasm.add(wasm); return null; }
        throw err;
    }
}

export async function warmGenericGrammars(langNames = GENERIC_LANGS.map((l) => l.name)) {
    const need = [...new Set(langNames)].filter((n) => !loaded.has(n) && GENERIC_LANGS.some((l) => l.name === n));
    if (!need.length) return;
    await ensureWasmInit();
    await Promise.all(need.map(async (name) => {
        const language = await loadWasmLanguage(GENERIC_LANGS.find((l) => l.name === name).wasm);
        if (!language) return;
        const scm = loadQuery(name);
        let query = null;
        if (scm) {
            try { query = new tsMod.Query(language, scm); }
            catch (err) {
                query = null;
                if (!warnedQueries.has(name)) {
                    warnedQueries.add(name);
                    console.error(`[plexer] query compile failed for ${name}: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
        loaded.set(name, { language, query });
    }));
}

/** Parses into plain objects. Returns null and sets `error` or `timeoutMs` on `failure` when the source can't be parsed. */
export function parsePlain(language, source, failure = {}) {
    try { return parseSyntax(tsMod, language, source, { failure }); }
    catch (err) { failure.error = err instanceof Error ? err.message : String(err); return null; }
}

export function parseWasm(language, source, parseMeta = null) {
    if (!tsMod) return null;
    try {
        const { tree, timedOut, timeoutMs } = parseTreeWithTimeout(parserFor(tsMod, language), source);
        if (timedOut) { if (parseMeta && typeof parseMeta === "object") { parseMeta.timedOut = true; parseMeta.timeoutMs = timeoutMs; } return null; }
        if (!tree) return null;
        // Each rootNode access creates a new wrapper. Hand ownership to the caller.
        const root = tree.rootNode;
        root._tree = tree;
        return root;
    } catch (err) {
        if (err instanceof Error) {
            if (parseMeta && typeof parseMeta === "object") parseMeta.error = err.message;
            return null;
        }
        throw err;
    }
}

// ── Per-Language Breadth Imports ─────────────────────────────────────────────

const clojureSymName = (n) => (n?.type === "sym_lit" ? (n.childForFieldName?.("name")?.text ?? n.text) : null);

function collectClojureNsSpec(node, prefix, out, aliases) {
    if (!node) return;
    if (node.type === "sym_lit") { const s = clojureSymName(node); if (s) out.push(prefix ? `${prefix}.${s}` : s); return; }
    if (node.type !== "vec_lit" && node.type !== "list_lit") return;
    const head = clojureSymName(node.namedChild(0));
    if (!head) return;
    const fullPrefix = prefix ? `${prefix}.${head}` : head, nested = [];
    for (let j = 1; j < node.namedChildCount; j++) {
        const item = node.namedChild(j);
        if (item?.type === "kwd_lit" && item.childForFieldName?.("name")?.text === "as") {
            const al = clojureSymName(node.namedChild(j + 1));
            if (al && aliases) aliases.set(al, fullPrefix);
        } else if (item?.type === "vec_lit" || item?.type === "list_lit") nested.push(item);
    }
    if (!nested.length) out.push(fullPrefix);
    else for (const sub of nested) collectClojureNsSpec(sub, fullPrefix, out, aliases);
}

const handleOcamlImport = (n, specs, aliases) => {
    if (n.type === "open_module" || n.type === "include_module") {
        const mod = n.childForFieldName?.("module")?.text?.trim();
        if (mod) specs.push(mod);
    } else if (n.type === "module_binding" && aliases) {
        const name = n.childForFieldName?.("name")?.text?.trim() ?? firstBreadthDesc(n, "module_name")?.text?.trim();
        const body = n.childForFieldName?.("body");
        if (name && body?.type === "module_path") aliases.set(name, body.text.trim());
    }
};

const BREADTH_IMPORT_HANDLERS = {
    ruby: extractRubyImports,
    c_sharp: extractCSharpImports,
    elixir: extractElixirImports,
    ocaml: handleOcamlImport,
    ocaml_interface: handleOcamlImport,
    scala(n, specs, aliases) {
        if (n.type !== "import_declaration") return;
        const parts = [];
        let selectors = null;
        for (const c of n.namedChildren) {
            if (c.type === "identifier" || c.type === "stable_identifier") parts.push(c.text);
            else if (c.type === "namespace_selectors") selectors = c;
        }
        const prefix = parts.join(".");
        if (!selectors) { if (prefix) specs.push(prefix); return; }
        for (const sel of selectors.namedChildren) {
            if (sel.type === "arrow_renamed_identifier") {
                const orig = sel.childForFieldName?.("name")?.text, al = sel.childForFieldName?.("alias")?.text;
                if (orig && prefix) specs.push(`${prefix}.${orig}`);
                if (al && orig && aliases) aliases.set(al, prefix ? `${prefix}.${orig}` : orig);
            } else if (sel.type === "identifier" && prefix) specs.push(`${prefix}.${sel.text}`);
            else if (sel.type === "namespace_wildcard" && prefix) specs.push(prefix);
        }
    },
    dart(n, specs, aliases) {
        if (n.type !== "import_or_export" && n.type !== "part_directive") return;
        const uri = firstBreadthDesc(n, "string_literal")?.text ? BREADTH_UNQUOTE(firstBreadthDesc(n, "string_literal").text) : null;
        if (!uri || uri.startsWith("dart:")) return;
        specs.push(uri);
        if (aliases && n.type === "import_or_export") {
            const id = n.namedChildren.find((c) => c.type === "identifier")?.text?.trim();
            if (id) aliases.set(id, uri);
        }
    },
    lua(n, specs) {
        if (n.type !== "function_call") return;
        const fn = n.childForFieldName?.("name")?.text, args = n.childForFieldName?.("arguments");
        const isDirect = fn === "require" || fn === "dofile";
        const isPcall = (fn === "pcall" || fn === "xpcall") && ["require", "dofile"].includes(args?.namedChild(0)?.text?.trim());
        if (!isDirect && !isPcall) return;
        const targetArg = isDirect ? args?.namedChild(0) : args?.namedChild(fn === "xpcall" ? 2 : 1);
        const strNode = targetArg?.type === "string" ? targetArg : null;
        const inner = strNode ? (firstBreadthDesc(strNode, "string_content")?.text ?? BREADTH_UNQUOTE(strNode.text)) : null;
        if (inner) specs.push(inner);
    },
    clojure(n, specs, aliases) {
        if (n.type !== "list_lit" || clojureSymName(n.namedChild(0)) !== "ns") return;
        for (let i = 1; i < n.namedChildCount; i++) {
            const ch = n.namedChild(i), kwd = ch?.type === "list_lit" && ch.namedChild(0)?.type === "kwd_lit" ? ch.namedChild(0).childForFieldName?.("name")?.text : null;
            if (kwd === "require" || kwd === "require-macros" || kwd === "use" || kwd === "import") {
                for (let j = 1; j < ch.namedChildCount; j++) collectClojureNsSpec(ch.namedChild(j), "", specs, aliases);
            }
        }
    },
    nix(n, specs) {
        if (n.type !== "apply_expression") return;
        const fn = n.childForFieldName?.("function");
        let arg = n.childForFieldName?.("argument");
        const fnName = fn?.type === "variable_expression" ? fn.text.trim() : fn?.type === "select_expression" ? fn.childForFieldName?.("attrpath")?.text?.split(".").pop()?.trim() : null;
        if (arg?.type === "parenthesized_expression") arg = arg.childForFieldName?.("expression") ?? arg.namedChild?.(0);
        if ((fnName === "import" || fnName === "callPackage") && arg?.type === "path_expression" && arg.text.trim()) specs.push(arg.text.trim());
    },
    solidity(n, specs) {
        if (n.type !== "import_directive") return;
        const src = n.childForFieldName?.("source")?.text;
        if (src) { const p = BREADTH_UNQUOTE(src); if (p) specs.push(p); }
    },
    zig(n, specs, aliases) {
        if (n.type !== "builtin_function" || firstBreadthDesc(n, "builtin_identifier")?.text?.trim() !== "@import") return;
        const sc = firstBreadthDesc(n.childForFieldName?.("arguments") ?? firstBreadthDesc(n, "arguments"), "string_content")?.text?.trim();
        if (!sc || sc === "std" || sc === "builtin" || sc === "root") return;
        specs.push(sc);
        if (!aliases) return;
        let p = n.parent;
        while (p && p.type !== "variable_declaration" && p.type !== "source_file") p = p.parent;
        const id = p?.type === "variable_declaration" ? p.namedChildren.find((c) => c.type === "identifier")?.text?.trim() : null;
        if (id) aliases.set(id, sc);
    },
    bash(n, specs) {
        if (n.type !== "command") return;
        const cmd = n.childForFieldName?.("name")?.text?.trim();
        if (!cmd) return;
        const normPath = (raw) => raw.replace(/^\$(?:\{(?:SCRIPT_DIR|BASE_DIR|DIR|HERE|ROOT|PWD|BASH_SOURCE[^}]*)\}|(?:SCRIPT_DIR|BASE_DIR|DIR|HERE|ROOT|PWD))\//, "./").trim();
        const cleanedCmd = normPath(BREADTH_UNQUOTE(cmd));
        if ((cleanedCmd.startsWith("./") || cleanedCmd.startsWith("../")) && /\.(?:sh|bash|zsh)$/i.test(cleanedCmd)) { specs.push(cleanedCmd); return; }
        const isSource = cmd === "source" || cmd === ".", isShellExec = cmd === "bash" || cmd === "sh" || cmd === "zsh";
        if (!isSource && !isShellExec) return;
        for (const ch of n.namedChildren) {
            if (ch.type === "command_name") continue;
            const cleaned = normPath(firstBreadthDesc(ch, "string_content")?.text ?? BREADTH_UNQUOTE(ch.text));
            if (cleaned && !cleaned.startsWith("-")) {
                if (isSource || cleaned.startsWith("./") || cleaned.startsWith("../") || /\.(?:sh|bash|zsh)$/i.test(cleaned)) specs.push(cleaned);
                break;
            }
        }
    },
    hcl(n, specs, _aliases, assetSpecs) {
        if (n.type === "function_call" && assetSpecs) {
            const fnName = n.namedChild(0)?.text?.trim();
            if (fnName !== "file" && fnName !== "templatefile" && fnName !== "fileset") return;
            const args = firstBreadthDesc(n, "function_arguments") ?? n;
            const strLit = firstBreadthDesc(args, "template_literal") ?? firstBreadthDesc(args, "string_lit");
            const clean = strLit ? BREADTH_UNQUOTE(strLit.text).replace(/^\$\{path\.(?:module|root)\}\//, "./").trim() : null;
            if (clean && !clean.includes("${")) assetSpecs.push({ spec: clean, line: n.startPosition.row + 1, refKind: `hcl_${fnName}` });
        } else if (n.type === "block" && n.namedChild(0)?.type === "identifier" && n.namedChild(0).text.trim() === "module") {
            const body = firstBreadthDesc(n, "body");
            const attr = body?.namedChildren.find((a) => a.type === "attribute" && a.namedChild(0)?.text?.trim() === "source");
            const tmpl = attr && (firstBreadthDesc(attr, "template_literal")?.text ?? firstBreadthDesc(attr, "string_lit")?.text);
            if (tmpl) { const s = BREADTH_UNQUOTE(tmpl); if (s) specs.push(s); }
        }
    },
    proto(n, specs) {
        if (n.type !== "import") return;
        const pNode = n.childForFieldName?.("path") ?? firstBreadthDesc(n, "string");
        if (pNode) { const p = BREADTH_UNQUOTE(pNode.text); if (p) specs.push(p); }
    },
    haskell(n, specs, aliases) {
        if (n.type !== "import") return;
        const mod = n.childForFieldName?.("module")?.text?.trim();
        if (!mod) return;
        specs.push(mod);
        const al = n.childForFieldName?.("alias")?.text?.trim();
        if (al && aliases) aliases.set(al, mod);
    },
    gleam(n, specs, aliases) {
        if (n.type !== "import") return;
        const mod = n.childForFieldName?.("module")?.text?.trim();
        if (!mod) return;
        specs.push(mod);
        const al = n.childForFieldName?.("alias")?.text?.trim() || mod.split("/").pop();
        if (al && aliases) aliases.set(al, mod);
    },
};

function extractBreadthImports(langName, root, rel, rawEdges, importAliases, source = "") {
    const specs = [], specLines = [], assetSpecs = [], handler = BREADTH_IMPORT_HANDLERS[langName];
    if (handler) {
        walkBreadth(root, (n) => {
            const before = specs.length;
            handler(n, specs, importAliases, assetSpecs);
            for (let k = before; k < specs.length; k++) specLines.push(n.startPosition.row + 1);
        });
    }
    if (source && (langName === "sql" || langName === "graphql")) {
        const lines = source.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            const m = langName === "sql"
                ? (/^\\ir?\s+['"]?([^\s'";]+)['"]?/i.exec(line) ?? /^SOURCE\s+['"]?([^\s'";]+)['"]?\s*;?$/i.exec(line))
                : /^#\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/.exec(line);
            if (m) { specs.push(m[1].trim()); specLines.push(i + 1); }
        }
    }
    const seen = new Set();
    for (let i = 0; i < specs.length; i++) {
        if (!seen.has(specs[i])) { seen.add(specs[i]); rawEdges.push({ source: rel, relation: "imports", specifier: specs[i], file: rel, line: specLines[i] ?? 1 }); }
    }
    for (const item of assetSpecs) {
        rawEdges.push({ source: rel, relation: "asset_link", specifier: item.spec, rawRef: item.spec, refKind: item.refKind, optionalAsset: true, file: rel, line: item.line });
    }
}

// ── Enclosing Owner & Call Qualifier Resolution ──────────────────────────────

const FN_BOUNDARY_NODES = new Set(["function_definition", "function_declaration", "method_declaration", "method_definition", "method", "singleton_method", "function_signature", "function_body", "lambda_expression"]);
const MEMBER_DEF_KINDS = new Set(["function", "method", "property", "variable", "constant"]);
const SIMPLE_OWNER_CONTAINERS = {
    c_sharp: new Set(["class_declaration", "struct_declaration", "record_declaration", "interface_declaration"]),
    scala: new Set(["class_definition", "object_definition", "trait_definition", "enum_definition"]),
    solidity: new Set(["contract_declaration", "interface_declaration", "library_declaration"]),
};
const RUST_MEMBER_KINDS = new Set(["function", "method", "constant", "type"]);
const OBJC_CONTAINERS = new Set(["class_interface", "class_implementation", "protocol_declaration"]);
const ZIG_CONTAINERS = new Set(["struct_declaration", "enum_declaration", "union_declaration"]);
const DART_CONTAINERS = new Set(["class_definition", "enum_declaration", "extension_declaration"]);
const ELIXIR_MODS = new Set(["defmodule", "defprotocol", "defimpl"]);
const FIELD_QUAL_LANGS = new Set(["zig", "gleam", "scala"]);
const BASH_BUILTINS = new Set([".", "source", "echo", "printf", "exit", "return", "set", "unset", "cd", "pwd", "export", "local", "declare", "readonly", "typeset", "test", "[", "[[", "true", "false", "shift", "eval", "exec", "trap", "wait", "read", "command", "builtin", "type", "hash"]);
const TAG_REF_KEYS = ["reference.class", "reference.interface", "reference.implementation", "reference.module"];
const HCL_LABEL_KINDS = { module: "module", variable: "variable", output: "constant" };

const firstIdent = (n) => n?.namedChildren.find((c) => c.type === "identifier")?.text?.trim() ?? null;

const LANG_OWNER_STEP = {
    ruby: (cur) => (cur.type === "method" || cur.type === "singleton_method" ? false : (cur.type === "class" || cur.type === "module") ? rubyNodeConstName(cur.childForFieldName?.("name")) : undefined),
    objc: (cur) => (OBJC_CONTAINERS.has(cur.type) ? firstIdent(cur) : undefined),
    zig: (cur) => (FN_BOUNDARY_NODES.has(cur.type) ? false : ZIG_CONTAINERS.has(cur.type) ? (cur.parent?.type === "variable_declaration" ? firstIdent(cur.parent) : null) : undefined),
    dart: (cur) => (cur.type === "function_body" ? false : DART_CONTAINERS.has(cur.type) ? (cur.childForFieldName?.("name")?.text?.trim() ?? null) : cur.type === "mixin_declaration" ? firstIdent(cur) : undefined),
    elixir: (cur) => (cur.type === "call" && ELIXIR_MODS.has(cur.childForFieldName?.("target")?.text?.trim()) ? (firstBreadthDesc(firstBreadthDesc(cur, "arguments"), "alias")?.text?.trim() ?? null) : undefined),
    proto: (cur) => (cur.type === "service" ? (firstBreadthDesc(cur, "service_name")?.text?.trim() ?? null) : undefined),
    ocaml: (cur) => (cur.type === "class_binding" || cur.type === "class_type_binding" ? (firstBreadthDesc(cur, "class_name")?.text?.trim() ?? firstBreadthDesc(cur, "class_type_name")?.text?.trim() ?? null) : undefined),
};
LANG_OWNER_STEP.ocaml_interface = LANG_OWNER_STEP.ocaml;

function genericEnclosingOwner(langName, defKind, scopeNode, defNode) {
    if (langName === "rust") {
        if (!RUST_MEMBER_KINDS.has(defKind)) return null;
        for (let p = defNode?.parent; p; p = p.parent) {
            if ((p.type === "function_item" || p.type === "function_signature_item") && p.startIndex !== scopeNode?.startIndex) return null;
            if (p.type === "impl_item") return firstBreadthDesc(p.childForFieldName?.("type"), "type_identifier")?.text ?? null;
            if (p.type === "trait_item") return p.childForFieldName?.("name")?.text ?? null;
        }
        return null;
    }
    if (!MEMBER_DEF_KINDS.has(defKind)) return null;
    if (langName === "cpp" || langName === "cuda") return cppEnclosingOwner(defKind, defNode, scopeNode);
    const simple = SIMPLE_OWNER_CONTAINERS[langName];
    const step = simple
        ? (cur) => (FN_BOUNDARY_NODES.has(cur.type) ? false : simple.has(cur.type) ? (cur.childForFieldName?.("name")?.text?.trim() ?? null) : undefined)
        : LANG_OWNER_STEP[langName];
    if (!step) return null;
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        const res = step(cur);
        if (res === false) break;
        if (res !== undefined) return res;
    }
    return null;
}

function extractGenericCallQualifier(langName, nameNode, importAliases) {
    const p = nameNode?.parent;
    if (!p) return null;
    let rawQual = null;
    if (p.type === "qualified_identifier") rawQual = p.childForFieldName?.("scope")?.text?.replace(/<[^>]*>/g, "").trim();
    else if (p.type === "dot" && langName === "elixir") rawQual = p.childForFieldName?.("left")?.text?.trim();
    else if (p.type === "sym_lit" && langName === "clojure") rawQual = p.childForFieldName?.("namespace")?.text?.trim();
    else if ((p.type === "field_expression" || p.type === "field_access") && FIELD_QUAL_LANGS.has(langName)) {
        const recv = p.childForFieldName?.("value") ?? p.childForFieldName?.("record") ?? p.namedChild?.(0);
        if (recv?.type === "identifier") rawQual = recv.text.trim();
    } else if (p.type === "qualified" && langName === "haskell") rawQual = p.childForFieldName?.("module")?.text?.trim();
    else if (p.type === "value_path" && (langName === "ocaml" || langName === "ocaml_interface")) rawQual = firstBreadthDesc(p, "module_path")?.text?.trim();
    else if (p.type === "message_expression" && langName === "objc") {
        const r = p.childForFieldName?.("receiver");
        if (r?.type === "identifier" && r.text !== "self" && r.text !== "super") rawQual = r.text.trim();
    } else if (p.type === "member_expression" && langName === "solidity") {
        const o = p.childForFieldName?.("object");
        if (o?.type === "identifier" && o.text !== "this" && o.text !== "super") rawQual = o.text.trim();
    }
    if (!rawQual) return null;
    const aliased = importAliases?.get?.(rawQual) ?? null, short = rawQual.includes("::") ? rawQual.split("::").pop() : rawQual;
    return aliased ? { qualifier: short, viaAlias: aliased } : { qualifier: short };
}

// ── Tag Extraction, Breadth Extras & Fallback Walker ─────────────────────────

function recordTagDefCapture(cap, ctx, defNameAt) {
    const defKey = Object.keys(cap).find((k) => k.startsWith("definition."));
    if (!defKey || !cap.name) return;
    const defKind = KIND[defKey.slice(11)] ?? "function";
    let isDecl = ctx.langName === "objc" && cap[defKey]?.type === "method_declaration";
    if ((ctx.langName === "c" || ctx.langName === "cpp" || ctx.langName === "cuda") && (defKind === "function" || defKind === "method")) {
        const role = classifyCCppFnNode(cap[defKey]);
        if (role === null || (role === "proto" && !ctx.isHeaderFile)) return;
        if (role === "proto") isDecl = true;
    }
    defNameAt.add(cap.name.startIndex);
    const scopeNode = defScope(cap[defKey], ctx.langName);
    ctx.mkDef(cap.name.text, defKind, scopeNode, genericEnclosingOwner(ctx.langName, defKind, scopeNode, cap[defKey]), { declaration: isDecl, nameNode: cap.name });
}

function tagsExtract(ctx) {
    const { root, rel, defs, rawEdges, langName, importAliases, contexts } = ctx;
    const defNameAt = new Set(), ignoreRanges = [], calls = [], seenCallAt = new Set(), refs = [], seenRefAt = new Set();
    for (const captures of root.matches) {
        const cap = {};
        for (const c of captures) {
            if (c.name === "ignore" && c.node) ignoreRanges.push({ start: c.node.startIndex, end: c.node.endIndex });
            else if (!(c.name in cap)) cap[c.name] = c.node;
        }
        recordTagDefCapture(cap, ctx, defNameAt);
        if (("reference.call" in cap || "reference.send" in cap) && cap.name && !seenCallAt.has(cap.name.startIndex) && !(langName === "bash" && BASH_BUILTINS.has(cap.name.text))) {
            seenCallAt.add(cap.name.startIndex);
            calls.push({ name: cap.name.text, at: cap.name.startIndex, end: cap.name.endIndex, node: cap.name, line: cap.name.startPosition.row + 1 });
        }
        if (TAG_REF_KEYS.some((k) => k in cap) && cap.name && !seenRefAt.has(cap.name.startIndex)) {
            seenRefAt.add(cap.name.startIndex);
            refs.push({ name: cap.name.text, at: cap.name.startIndex, end: cap.name.endIndex, line: cap.name.startPosition.row + 1 });
        }
    }
    if (ctx.definitions) return;
    ignoreRanges.sort((a, b) => a.start - b.start || a.end - b.end);
    const mergedIgnores = [];
    for (const r of ignoreRanges) {
        const last = mergedIgnores[mergedIgnores.length - 1];
        if (last && r.start <= last.end) { if (r.end > last.end) last.end = r.end; }
        else mergedIgnores.push({ start: r.start, end: r.end });
    }
    const isIgnored = (at, end) => {
        let lo = 0, hi = mergedIgnores.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const r = mergedIgnores[mid];
            if (at < r.start) hi = mid - 1;
            else if (at > r.end) lo = mid + 1;
            else return end <= r.end;
        }
        return false;
    };
    const callResolver = contexts.cppCtx ? createCppCallResolver(contexts.cppCtx)
            : contexts.csCtx ? createCSharpCallResolver(contexts.csCtx, importAliases)
                : contexts.rubyCtx ? createRubyCallResolver(contexts.rubyCtx) : null;
    for (const c of calls) {
        if (defNameAt.has(c.at) || isIgnored(c.at, c.end)) continue;
        const meta = callResolver ? callResolver(c.node) : extractGenericCallQualifier(langName, c.node, importAliases);
        rawEdges.push({ source: enclosingDef(defs, c.at)?.id ?? rel, relation: "calls", file: rel, name: c.name, line: c.line, ...(meta ?? {}) });
    }
    for (const r of refs) {
        if (defNameAt.has(r.at) || isIgnored(r.at, r.end)) continue;
        const enc = enclosingDef(defs, r.at);
        if (enc) rawEdges.push({ source: enc.id, relation: "references", file: rel, name: r.name, line: r.line });
    }
}

const TREE_EXTRA_HANDLERS = {
    hcl: (n, rel, defs, mkDef) => {
        if (n.type !== "block") return;
        const bt = n.namedChild(0)?.type === "identifier" ? n.namedChild(0).text.trim() : null;
        const labels = n.namedChildren.slice(1).filter((c) => c.type === "string_lit").map((c) => firstBreadthDesc(c, "template_literal")?.text ?? BREADTH_UNQUOTE(c.text)).filter(Boolean);
        if (bt && HCL_LABEL_KINDS[bt] && labels[0]) mkDef(labels[0], HCL_LABEL_KINDS[bt], n);
        else if ((bt === "resource" || bt === "data") && labels.length >= 2) mkDef(`${labels[0]}.${labels[1]}`, "struct", n, labels[0]);
        else if (bt === "locals") for (const a of firstBreadthDesc(n, "body")?.namedChildren ?? []) if (a.type === "attribute" && a.namedChild(0)?.text?.trim()) mkDef(a.namedChild(0).text.trim(), "variable", a);
    },
    solidity: (n, rel, defs, mkDef, rawEdges) => {
        if (n.type === "constructor_definition") mkDef("constructor", "method", n, enclosingContainerDef(defs, n.startIndex)?.name ?? null);
        else if (n.type === "inheritance_specifier") pushHeritageEdge(defs, rawEdges, rel, n, "extends", firstBreadthDesc(n.childForFieldName?.("ancestor") ?? n, "identifier")?.text);
    },
    objc: (n, rel, defs, _mkDef, rawEdges) => {
        if (n.type !== "class_interface") return;
        pushHeritageEdge(defs, rawEdges, rel, n, "extends", n.childForFieldName?.("superclass")?.text);
        for (const id of collectBreadthDesc(firstBreadthDesc(n, "parameterized_arguments"), "identifier")) pushHeritageEdge(defs, rawEdges, rel, n, "implements", id.text);
    },
    scala: (n, rel, defs, _mkDef, rawEdges) => {
        if (n.type !== "extends_clause") return;
        for (const ch of n.namedChildren) pushHeritageEdge(defs, rawEdges, rel, n, "extends", ch.type === "type_identifier" ? ch.text : ch.type === "generic_type" ? firstBreadthDesc(ch, "type_identifier")?.text : null);
    },
    dart: (n, rel, defs, _mkDef, rawEdges) => {
        if (n.type !== "superclass" && n.type !== "interfaces" && n.type !== "mixins") return;
        for (const tid of collectBreadthDesc(n, "type_identifier")) pushHeritageEdge(defs, rawEdges, rel, n, n.type === "superclass" ? "extends" : "implements", tid.text);
    },
    graphql: (n, rel, defs, _mkDef, rawEdges) => {
        if (n.type !== "implements_interfaces") return;
        for (const nt of collectBreadthDesc(n, "named_type")) pushHeritageEdge(defs, rawEdges, rel, n, "implements", firstBreadthDesc(nt, "name")?.text);
    },
};

function extractTreeExtras(langName, root, rel, defs, mkDef, rawEdges) {
    const handler = TREE_EXTRA_HANDLERS[langName];
    if (handler) walkBreadth(root, (n) => handler(n, rel, defs, mkDef, rawEdges));
}

const DEF_SUFFIX = /(declaration|definition|_item|_specifier|_decl|_def|_binding)$/;
const KIND_RULES = [
    [/method|constructor/, "method"], [/func|function|def\b|subroutine|procedure/, "function"],
    [/class/, "class"], [/struct|record/, "struct"], [/interface|trait|protocol/, "interface"],
    [/enum/, "enum"], [/module|namespace|package|mod_/, "module"], [/const/, "constant"],
    [/type|alias/, "type"], [/(^|_)(val|var|let|field|property)/, "variable"],
];

function classifyKind(type) {
    if (KIND_BY_NODE_TYPE.has(type)) return KIND_BY_NODE_TYPE.get(type);
    const t = type.toLowerCase();
    const kind = (DEF_SUFFIX.test(t) || /^(class|struct|enum|interface|trait|module|namespace)/.test(t))
        ? (KIND_RULES.find(([re]) => re.test(t))?.[1] ?? null) : null;
    KIND_BY_NODE_TYPE.set(type, kind);
    return kind;
}

function walkExtract(root, mkDef) {
    walkBreadth(root, (n) => {
        const kind = classifyKind(n.type);
        if (!kind) return;
        let name = n.childForFieldName?.("name")?.text || null;
        if (!name) {
            const stack = [{ n, d: 0 }];
            for (let qi = 0; qi < stack.length && qi < 12; qi++) {
                const { n: cur, d } = stack[qi];
                if (d > 0 && /identifier|name/.test(cur.type) && cur.text && !cur.text.includes("\n")) { name = cur.text; break; }
                if (d < 3) for (let i = 0; i < (cur.namedChildCount ?? 0); i++) stack.push({ n: cur.namedChild(i), d: d + 1 });
            }
        }
        if (name) mkDef(name, kind, n);
    });
}

export function extractGeneric(rel, source, langName = genericLangOf(rel)?.name, opts = null) {
    if (langName === "luau") return extractLuau(rel, source, loaded.get("luau"), tsMod);
    if (langName === "lua" && opts?.luauMode && loaded.has("luau")) {
        try {
            const res = extractLuau(rel, source, loaded.get("luau"), tsMod);
            if (res?.nodes?.[0]) res.nodes[0].luauMode = true;
            return res;
        } catch (err) {
            if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) throw err;
            /* fall back to standard lua */
        }
    }
    const nodes = [{
        id: rel, name: rel.split("/").pop() ?? rel, kind: "file", path: rel,
        span: `L1-L${Math.max(1, source.split("\n").length)}`, signature: null, exported: true,
        origin: "generic", body_hash: contentHash(source), chars: source.length,
        summary_state: "pending", summary: null, crux: null,
    }];
    const rawEdges = [], entry = loaded.get(langName);
    if (!entry || !tsMod) return { nodes, rawEdges };
    const failure = {};
    let root;
    const parse = (text) => parseSyntax(tsMod, entry.language, text, { query: entry.query, failure });
    try { root = langName === "rust" ? parseMacroCalls(parse, source) : parse(source); }
    catch (err) { throw new Error(`${langName} grammar threw: ${err instanceof Error ? err.message : String(err)}`); }
    if (failure.timeoutMs) return { nodes, rawEdges, warning: formatParseTimeoutWarning(rel, failure.timeoutMs) };
    if (!root) return { nodes, rawEdges };
    const lines = source.split("\n"), defs = [], minted = new Set([rel]), spanSeen = new Set();
    const isHeader = /\.(?:h|hh|hpp|hxx|h\+\+|cuh)$/i.test(rel), isCpp = langName === "c" || langName === "cpp" || langName === "cuda";
    const typeLanguage = TYPE_LANGUAGES[langName], definitions = typeLanguage ? new Definitions() : null;
    const visibilityCtx = langName === "ruby" ? collectRubyVisibility(root) : null;
    const contexts = {
        cppCtx: isCpp ? createCppExtractorContext(root) : null,
        csCtx: langName === "c_sharp" ? createCSharpExtractorContext(root) : null,
        rubyCtx: langName === "ruby" ? createRubyExtractorContext(root) : null,
    };
    const activeCtx = contexts.cppCtx ?? contexts.csCtx ?? contexts.rubyCtx;
    const mkDef = (name, kind, whole, owner = null, extraMeta = null) => {
        if (spanSeen.has(whole.startIndex)) return;
        spanSeen.add(whole.startIndex);
        const effKind = owner && kind === "function" ? "method" : kind, id = mintId(`${rel}#${owner ? `${owner}.${name}` : name}`, minted);
        const startRow = whole.startPosition.row, rawSlice = source.slice(whole.startIndex, whole.endIndex);
        const retEntry = activeCtx?.fnReturns?.get(owner ? `${owner}.${name}` : name);
        const returnType = typeof retEntry === "string" ? retEntry : (retEntry?.type ?? null);
        const returnTypeArgs = typeof retEntry === "object" ? retEntry?.typeArgs : null;
        const typeParams = effKind !== "function" && effKind !== "method" ? (activeCtx?.typeParamsByType?.get(name) ?? null) : null;
        const node = {
            id, name, kind: effKind, path: rel, span: `L${startRow + 1}-L${whole.endPosition.row + 1}`,
            signature: (lines[startRow] ?? "").trim().replace(/\s*\{?\s*$/, "") || null,
            exported: genericExported(langName, whole, name, visibilityCtx), origin: "generic",
            body_hash: contentHash(rawSlice), summary_state: "pending",
            summary: extractLeadingSummary(lines, startRow, rawSlice, langName), crux: null,
            ...(owner ? { owner } : {}), ...(extraMeta?.declaration ? { declaration: true } : {}),
            ...(returnType ? { returnType } : {}), ...(returnTypeArgs?.length ? { returnTypeArgs } : {}),
            ...(typeParams?.length ? { typeParams } : {}),
        };
        nodes.push(node);
        definitions?.add(id, whole, extraMeta?.nameNode);
        defs.push({ id, startIndex: whole.startIndex, endIndex: whole.endIndex, name, kind: effKind, owner });
    };
    const importAliases = new Map();
    if (isCpp || langName === "objc") extractIncludes(root, rel, rawEdges);
    else if (langName === "rust") extractRustImports(root, rel, rawEdges);
    else extractBreadthImports(langName, root, rel, rawEdges, importAliases, source);
    if (entry.query) tagsExtract({ root, rel, mkDef, defs, rawEdges, langName, isHeaderFile: isHeader, importAliases, contexts, definitions });
    else walkExtract(root, mkDef);
    if (definitions) rawEdges.push({ source: rel, relation: "uses", file: rel, lang: langName, types: collectTypes(root, typeLanguage, definitions, new Map()) });
    if (langName === "elixir") extractElixirExtras(root, rel, defs, mkDef, rawEdges);
    else if (langName === "ruby") extractRubyExtras(root, rel, defs, mkDef, rawEdges);
    else if (langName === "c_sharp") extractCSharpExtras(root, rel, defs, rawEdges);
    else if (isCpp) extractCppExtras(root, rel, defs, rawEdges);
    else if (["hcl", "solidity", "objc", "scala", "dart", "graphql"].includes(langName)) extractTreeExtras(langName, root, rel, defs, mkDef, rawEdges);
    return { nodes, rawEdges };
}
