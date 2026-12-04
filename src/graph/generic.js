/**
 * Generic & breadth-promoted extractor tier — WASM Tree-sitter extraction over
 * `queries/*.scm` plus depth extraction modules in `./breadth/*` for Rust,
 * C/C++, C#, Ruby, and Elixir (alongside Luau dispatch to `./luau.js`).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { contentHash, fileResidual, mintId, searchBody } from "../util/id.js";
import { KIND, defScope, enclosingDef, extractLeadingSummary } from "./extract/ast.js";
import { extractLuau } from "./luau/extract-calls.js";
import { formatParseTimeoutWarning, parseTreeWithTimeout } from "./parse-timeout.js";
import { genericExported } from "./extract/visibility.js";
import { GENERIC_LANGS, genericExtensions, genericLangOf } from "./languages.js";
import { BREADTH_UNQUOTE, collectBreadthDesc, firstBreadthDesc, pushHeritageEdge, enclosingContainerDef } from "./breadth/shared.js";
import {
    createRustCallResolver,
    createRustExtractorContext,
    extractRustCallbackRefs,
    extractRustImportsAndExtras,
} from "./breadth/rust.js";
import {
    classifyCCppFnNode,
    cppEnclosingOwner,
    createCppCallResolver,
    createCppExtractorContext,
    extractCppExtras,
    extractIncludes,
} from "./breadth/cpp.js";
import {
    createCSharpCallResolver,
    createCSharpExtractorContext,
    extractCSharpExtras,
    extractCSharpImports,
} from "./breadth/csharp.js";
import {
    collectRubyVisibility,
    createRubyCallResolver,
    createRubyExtractorContext,
    extractRubyExtras,
    extractRubyImports,
    rubyNodeConstName,
} from "./breadth/ruby.js";
import { extractElixirExtras, extractElixirImports } from "./breadth/elixir.js";

export { GENERIC_LANGS, genericExtensions, genericLangOf };

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const QUERY_DIRS = [join(HERE, "queries"), join(HERE, "..", "..", "src", "graph", "queries")];
const loaded = new Map();
let tsMod = null;
let initPromise = null;

async function ensureWasmInit() {
    if (!tsMod) {
        tsMod = await import("web-tree-sitter");
        initPromise = initPromise ?? tsMod.Parser.init();
    }
    await initPromise;
}

function requireWasm(wasm) {
    const localWasm = join(HERE, "..", "..", "grammars", `tree-sitter-${wasm}.wasm`);
    try {
        return readFileSync(localWasm);
    }
    catch {
        /* fall through to tree-sitter-wasm package */
    }
    let resolvedWasm = null;
    try {
        const p = require.resolve(`tree-sitter-wasm/${wasm}/tree-sitter-${wasm}.wasm`);
        resolvedWasm = readFileSync(p);
    }
    catch {
        /* grammar not bundled in tree-sitter-wasm */
    }
    return resolvedWasm;
}

function loadQuery(name) {
    for (const dir of QUERY_DIRS) {
        try {
            const raw = readFileSync(join(dir, `${name}.scm`), "utf8");
            return raw.replace(/\(#(?:strip!|set!|set-adjacent!|select-adjacent!|make-range!|offset!|gsub!)[^()]*\)/g, "");
        }
        catch {
            /* try next dir */
        }
    }
    return null;
}

export async function warmGenericGrammars(langNames = GENERIC_LANGS.map((l) => l.name)) {
    const want = new Set(langNames);
    const need = [...want].filter((n) => !loaded.has(n) && GENERIC_LANGS.some((l) => l.name === n));
    if (need.length === 0)
        return;
    await ensureWasmInit();
    const { Query } = tsMod;
    await Promise.all(need.map(async (name) => {
        const row = GENERIC_LANGS.find((l) => l.name === name);
        const language = await loadWasmLanguage(row.wasm);
        if (!language)
            return;
        const scm = loadQuery(name);
        let query = null;
        if (scm) {
            try {
                query = new Query(language, scm);
            }
            catch {
                query = null;
            }
        }
        loaded.set(name, { language, query });
    }));
}

export async function loadWasmLanguage(wasm) {
    await ensureWasmInit();
    const bytes = requireWasm(wasm);
    if (!bytes)
        return null;
    let lang = null;
    try {
        lang = await tsMod.Language.load(bytes);
    }
    catch {
        /* invalid or unsupported WASM binary */
    }
    return lang;
}

const PARSE_CHUNK = 16384;
const PARSERS = new WeakMap();

function getParser(language) {
    let parser = PARSERS.get(language);
    if (!parser) {
        parser = new tsMod.Parser();
        parser.setLanguage(language);
        PARSERS.set(language, parser);
    }
    return parser;
}

export function parseWasm(language, source, parseMeta = null) {
    if (!tsMod)
        return null;
    let parsedRoot = null;
    try {
        const parser = getParser(language);
        const { tree, timedOut, timeoutMs } = parseTreeWithTimeout(parser, source, PARSE_CHUNK);
        if (timedOut) {
            if (parseMeta && typeof parseMeta === "object") {
                parseMeta.timedOut = true;
                parseMeta.timeoutMs = timeoutMs;
            }
            return null;
        }
        if (tree) {
            parsedRoot = tree.rootNode;
            parsedRoot._tree = tree;
        }
    }
    catch {
        /* parser failure degrades to null root */
    }
    return parsedRoot;
}

function fileNode(rel, source) {
    return {
        id: rel, name: rel.split("/").pop() ?? rel, kind: "file", path: rel,
        span: `L1-L${Math.max(1, source.split("\n").length)}`, signature: null,
        exported: true, origin: "generic", body_hash: contentHash(source),
        chars: Buffer.byteLength(source), summary_state: "pending", summary: null, crux: null,
    };
}

function lookupBreadthDefMeta(langName, name, kind, owner, contexts) {
    const retKey = owner ? `${owner}.${name}` : name;
    let returnType = null;
    let returnTypeArgs = null;
    let typeParams = null;
    if (langName === "rust" && contexts.rustCtx) {
        returnType = contexts.rustCtx.fnReturns.get(retKey) ?? null;
        if (kind !== "function" && kind !== "method")
            typeParams = contexts.rustCtx.typeParamsByType.get(name) ?? null;
    }
    else if ((langName === "cpp" || langName === "c" || langName === "cuda") && contexts.cppCtx) {
        const ri = contexts.cppCtx.fnReturns.get(retKey);
        if (ri) {
            returnType = ri.type;
            returnTypeArgs = ri.typeArgs;
        }
        if (kind !== "function" && kind !== "method")
            typeParams = contexts.cppCtx.typeParamsByType.get(name) ?? null;
    }
    else if (langName === "c_sharp" && contexts.csCtx) {
        const ri = contexts.csCtx.fnReturns.get(retKey);
        if (ri) {
            returnType = ri.type;
            returnTypeArgs = ri.typeArgs;
        }
        if (kind !== "function" && kind !== "method")
            typeParams = contexts.csCtx.typeParamsByType.get(name) ?? null;
    }
    else if (langName === "ruby" && contexts.rubyCtx) {
        returnType = contexts.rubyCtx.fnReturns.get(retKey) ?? null;
    }
    return { returnType, returnTypeArgs, typeParams };
}

function parseGenericTree(langName, source) {
    const entry = loaded.get(langName);
    if (!entry || !tsMod)
        return null;
    try {
        const { tree, timedOut, timeoutMs } = parseTreeWithTimeout(getParser(entry.language), source, PARSE_CHUNK);
        if (timedOut)
            return { entry, tree: null, timedOut: true, timeoutMs };
        return tree ? { entry, tree, timedOut: false, timeoutMs } : null;
    }
    catch (err) {
        throw new Error(`${langName} grammar threw: ${err instanceof Error ? err.message : String(err)}`);
    }
}

function createBreadthDefBuilder(rel, source, lines, langName, visibilityCtx, contexts, nodes, defs) {
    const minted = new Set([rel]);
    const spanSeen = new Set();
    return (name, kind, whole, owner = null, extraMeta = null) => {
        if (spanSeen.has(whole.startIndex))
            return;
        spanSeen.add(whole.startIndex);
        const effKind = owner && kind === "function" ? "method" : kind;
        const idName = owner ? `${owner}.${name}` : name;
        const id = mintId(`${rel}#${idName}`, minted);
        const startRow = whole.startPosition.row;
        const rawSlice = source.slice(whole.startIndex, whole.endIndex);
        const { returnType, returnTypeArgs, typeParams } = lookupBreadthDefMeta(langName, name, effKind, owner, contexts);
        const node = {
            id, name, kind: effKind, path: rel,
            span: `L${startRow + 1}-L${whole.endPosition.row + 1}`,
            signature: (lines[startRow] ?? "").trim().replace(/\s*\{?\s*$/, "") || null,
            exported: genericExported(langName, whole, name, visibilityCtx),
            origin: "generic",
            body_hash: contentHash(rawSlice),
            body_text: searchBody(rawSlice),
            summary_state: "pending",
            summary: extractLeadingSummary(lines, startRow, rawSlice, langName),
            crux: null,
        };
        if (owner) node.owner = owner;
        if (extraMeta?.declaration) node.declaration = true;
        if (returnType) node.returnType = returnType;
        if (returnTypeArgs?.length) node.returnTypeArgs = returnTypeArgs;
        if (typeParams?.length) node.typeParams = typeParams;
        nodes.push(node);
        defs.push({ id, startIndex: whole.startIndex, endIndex: whole.endIndex, name, kind: effKind, owner });
    };
}

function tryExtractLuaAsLuau(rel, source, opts) {
    if (opts?.luauMode && loaded.has("luau")) {
        try {
            const res = extractLuau(rel, source, loaded.get("luau"), tsMod);
            if (res?.nodes?.[0])
                res.nodes[0].luauMode = true;
            return res;
        }
        catch {
            /* fall back to standard lua extractor on non-Luau syntax */
        }
    }
    return null;
}

export function extractGeneric(rel, source, langName = genericLangOf(rel)?.name, opts = null) {
    if (langName === "luau")
        return extractLuau(rel, source, loaded.get("luau"), tsMod);
    if (langName === "lua") {
        const luauRes = tryExtractLuaAsLuau(rel, source, opts);
        if (luauRes)
            return luauRes;
    }
    const nodes = [fileNode(rel, source)];
    const rawEdges = [];
    const parsed = parseGenericTree(langName, source);
    if (!parsed)
        return { nodes, rawEdges };
    if (parsed.timedOut)
        return { nodes, rawEdges, warning: formatParseTimeoutWarning(rel, parsed.timeoutMs) };
    const { entry, tree } = parsed;
    try {
        const lines = source.split("\n");
        const defs = [];
        const isHeaderFile = /\.(?:h|hh|hpp|hxx|h\+\+|cuh)$/i.test(rel);
        const visibilityCtx = langName === "ruby" ? collectRubyVisibility(tree.rootNode) : null;
        const contexts = {
            rustCtx: langName === "rust" ? createRustExtractorContext(tree.rootNode) : null,
            cppCtx: (langName === "c" || langName === "cpp" || langName === "cuda") ? createCppExtractorContext(tree.rootNode) : null,
            csCtx: langName === "c_sharp" ? createCSharpExtractorContext(tree.rootNode) : null,
            rubyCtx: langName === "ruby" ? createRubyExtractorContext(tree.rootNode) : null,
        };
        const mkDef = createBreadthDefBuilder(rel, source, lines, langName, visibilityCtx, contexts, nodes, defs);
        const importAliases = new Map();
        let rustImportedSymbols = null;
        if (langName === "c" || langName === "cpp" || langName === "objc" || langName === "cuda")
            extractIncludes(tree.rootNode, rel, rawEdges);
        else if (langName === "rust")
            rustImportedSymbols = extractRustImportsAndExtras(tree.rootNode, rel, defs, rawEdges);
        else
            extractBreadthImports(langName, tree.rootNode, rel, rawEdges, importAliases, source);
        if (entry.query)
            tagsExtract(entry.query, tree.rootNode, rel, mkDef, defs, rawEdges, langName, isHeaderFile, importAliases, contexts);
        else
            walkExtract(tree.rootNode, mkDef);
        if (langName === "rust" && rustImportedSymbols)
            extractRustCallbackRefs(tree.rootNode, rel, defs, rawEdges, rustImportedSymbols, contexts.rustCtx);
        extractBreadthExtras(langName, tree.rootNode, rel, defs, mkDef, rawEdges);
    }
    finally {
        tree.delete?.();
    }
    nodes[0].body_text = fileResidual(source, nodes.slice(1));
    return { nodes, rawEdges };
}

function clojureSymName(node) {
    return node?.type === "sym_lit" ? (node.childForFieldName?.("name")?.text ?? node.text) : null;
}
function collectClojureNsSpec(node, prefix, out, aliases) {
    if (!node)
        return;
    if (node.type === "sym_lit") {
        const sym = clojureSymName(node);
        if (sym)
            out.push(prefix ? `${prefix}.${sym}` : sym);
        return;
    }
    if (node.type !== "vec_lit" && node.type !== "list_lit")
        return;
    const headName = clojureSymName(node.namedChild(0));
    if (!headName)
        return;
    const fullPrefix = prefix ? `${prefix}.${headName}` : headName;
    const nested = [];
    for (let j = 1; j < node.namedChildCount; j++) {
        const item = node.namedChild(j);
        if (item?.type === "kwd_lit" && item.childForFieldName?.("name")?.text === "as") {
            const next = node.namedChild(j + 1);
            const aliasName = clojureSymName(next);
            if (aliasName && aliases)
                aliases.set(aliasName, fullPrefix);
        }
        else if (item?.type === "vec_lit" || item?.type === "list_lit") {
            nested.push(item);
        }
    }
    if (nested.length === 0) {
        out.push(fullPrefix);
        return;
    }
    for (const sub of nested)
        collectClojureNsSpec(sub, fullPrefix, out, aliases);
}
function extractClojureNsForm(nsForm, out, aliases) {
    for (let i = 0; i < nsForm.namedChildCount; i++) {
        const child = nsForm.namedChild(i);
        if (child?.type !== "list_lit")
            continue;
        const first = child.namedChild(0);
        const kwd = first?.type === "kwd_lit" ? first.childForFieldName?.("name")?.text : null;
        if (kwd !== "require" && kwd !== "require-macros" && kwd !== "use" && kwd !== "import")
            continue;
        for (let j = 1; j < child.namedChildCount; j++)
            collectClojureNsSpec(child.namedChild(j), "", out, aliases);
    }
}
function recordScalaSelectorImport(sel, prefix, specs, aliases) {
    if (sel.type === "arrow_renamed_identifier") {
        const orig = sel.childForFieldName?.("name")?.text;
        const alias = sel.childForFieldName?.("alias")?.text;
        if (orig && prefix)
            specs.push(`${prefix}.${orig}`);
        if (alias && orig && aliases)
            aliases.set(alias, prefix ? `${prefix}.${orig}` : orig);
        return;
    }
    if (sel.type === "identifier" && prefix)
        specs.push(`${prefix}.${sel.text}`);
    else if (sel.type === "namespace_wildcard" && prefix)
        specs.push(prefix);
}

function extractScalaBreadthImports(n, specs, aliases) {
    const parts = [];
    let selectors = null;
    for (let i = 0; i < n.namedChildCount; i++) {
        const c = n.namedChild(i);
        if (c.type === "identifier" || c.type === "stable_identifier")
            parts.push(c.text);
        else if (c.type === "namespace_selectors")
            selectors = c;
    }
    const prefix = parts.join(".");
    if (!selectors) {
        if (prefix)
            specs.push(prefix);
        return;
    }
    for (let i = 0; i < selectors.namedChildCount; i++)
        recordScalaSelectorImport(selectors.namedChild(i), prefix, specs, aliases);
}
function extractOcamlOpenOrInclude(n, specs) {
    if (n.type !== "open_module" && n.type !== "include_module")
        return;
    const mod = n.childForFieldName?.("module")?.text?.trim();
    if (mod)
        specs.push(mod);
}

function extractHclAssetFunctionCall(n, assetSpecs) {
    if (!assetSpecs)
        return;
    const fnName = n.namedChild(0)?.text?.trim();
    if (fnName !== "file" && fnName !== "templatefile" && fnName !== "fileset")
        return;
    const argsNode = firstBreadthDesc(n, "function_arguments") ?? n;
    const strLit = firstBreadthDesc(argsNode, "template_literal") ?? firstBreadthDesc(argsNode, "string_lit");
    const rawPath = strLit ? BREADTH_UNQUOTE(strLit.text) : null;
    if (!rawPath)
        return;
    const clean = rawPath.replace(/^\$\{path\.(?:module|root)\}\//, "./").trim();
    if (clean && !clean.includes("${"))
        assetSpecs.push({ spec: clean, line: n.startPosition.row + 1, refKind: `hcl_${fnName}` });
}

function extractHclModuleSourceAttr(n, specs) {
    const kindId = n.namedChild(0)?.type === "identifier" ? n.namedChild(0).text.trim() : null;
    if (kindId !== "module")
        return;
    const body = firstBreadthDesc(n, "body");
    if (!body)
        return;
    for (let i = 0; i < body.namedChildCount; i++) {
        const attr = body.namedChild(i);
        if (attr?.type !== "attribute" || attr.namedChild(0)?.text?.trim() !== "source")
            continue;
        const tmpl = firstBreadthDesc(attr, "template_literal")?.text ?? firstBreadthDesc(attr, "string_lit")?.text;
        const spec = tmpl ? BREADTH_UNQUOTE(tmpl) : null;
        if (spec) specs.push(spec);
        break;
    }
}

const BREADTH_IMPORT_HANDLERS = {
    ruby: extractRubyImports,
    c_sharp: extractCSharpImports,
    elixir: extractElixirImports,
    scala(n, specs, aliases) {
        if (n.type === "import_declaration")
            extractScalaBreadthImports(n, specs, aliases);
    },
    dart(n, specs, aliases) {
        if (n.type !== "import_or_export" && n.type !== "part_directive")
            return;
        const lit = firstBreadthDesc(n, "string_literal")?.text;
        const uri = lit ? BREADTH_UNQUOTE(lit) : null;
        if (uri && !uri.startsWith("dart:")) {
            specs.push(uri);
            if (aliases && n.type === "import_or_export") {
                for (let i = 0; i < n.namedChildCount; i++) {
                    const ch = n.namedChild(i);
                    if (ch?.type === "identifier") {
                        aliases.set(ch.text.trim(), uri);
                        break;
                    }
                }
            }
        }
    },
    lua(n, specs) {
        if (n.type !== "function_call")
            return;
        const fn = n.childForFieldName?.("name")?.text;
        const args = n.childForFieldName?.("arguments");
        if (fn === "require" || fn === "dofile") {
            const strNode = firstBreadthDesc(args, "string");
            const inner = strNode ? (firstBreadthDesc(strNode, "string_content")?.text ?? BREADTH_UNQUOTE(strNode.text)) : null;
            if (inner)
                specs.push(inner);
            return;
        }
        if ((fn === "pcall" || fn === "xpcall") && args) {
            const firstArg = args.namedChild(0)?.text?.trim();
            if (firstArg === "require" || firstArg === "dofile") {
                const strNodes = collectBreadthDesc(args, "string");
                const strNode = strNodes[0];
                const inner = strNode ? (firstBreadthDesc(strNode, "string_content")?.text ?? BREADTH_UNQUOTE(strNode.text)) : null;
                if (inner)
                    specs.push(inner);
            }
        }
    },
    clojure(n, specs, aliases) {
        if (n.type !== "list_lit")
            return;
        const head = n.namedChild(0);
        const hName = head?.type === "sym_lit" ? head.childForFieldName?.("name")?.text : null;
        if (hName === "ns")
            extractClojureNsForm(n, specs, aliases);
    },
    nix(n, specs) {
        if (n.type !== "apply_expression")
            return;
        const fn = n.childForFieldName?.("function");
        let arg = n.childForFieldName?.("argument");
        const fnName = fn?.type === "variable_expression"
            ? fn.text.trim()
            : fn?.type === "select_expression" ? fn.childForFieldName?.("attrpath")?.text?.split(".").pop()?.trim() : null;
        if (arg?.type === "parenthesized_expression")
            arg = arg.childForFieldName?.("expression") ?? arg.namedChild?.(0);
        if ((fnName === "import" || fnName === "callPackage") && arg?.type === "path_expression") {
            const p = arg.text.trim();
            if (p)
                specs.push(p);
        }
    },
    solidity(n, specs) {
        if (n.type !== "import_directive")
            return;
        const src = n.childForFieldName?.("source")?.text;
        const p = src ? BREADTH_UNQUOTE(src) : null;
        if (p)
            specs.push(p);
    },
    ocaml(n, specs, aliases) {
        extractOcamlOpenOrInclude(n, specs);
        if (n.type === "module_binding" && aliases) {
            const name = n.childForFieldName?.("name")?.text?.trim() ?? firstBreadthDesc(n, "module_name")?.text?.trim();
            const body = n.childForFieldName?.("body");
            if (name && body?.type === "module_path")
                aliases.set(name, body.text.trim());
        }
    },
    ocaml_interface(n, specs, aliases) {
        extractOcamlOpenOrInclude(n, specs);
        if (n.type === "module_binding" && aliases) {
            const name = firstBreadthDesc(n, "module_name")?.text?.trim();
            const body = n.childForFieldName?.("body");
            if (name && body?.type === "module_path")
                aliases.set(name, body.text.trim());
        }
    },
    zig(n, specs, aliases) {
        if (n.type !== "builtin_function")
            return;
        const bid = firstBreadthDesc(n, "builtin_identifier")?.text?.trim();
        if (bid !== "@import")
            return;
        const args = n.childForFieldName?.("arguments") ?? firstBreadthDesc(n, "arguments");
        const sc = firstBreadthDesc(args, "string_content")?.text?.trim();
        if (!sc || sc === "std" || sc === "builtin" || sc === "root")
            return;
        specs.push(sc);
        if (aliases) {
            let p = n.parent;
            while (p && p.type !== "variable_declaration" && p.type !== "source_file")
                p = p.parent;
            if (p?.type === "variable_declaration") {
                for (let i = 0; i < p.namedChildCount; i++) {
                    const ch = p.namedChild(i);
                    if (ch?.type === "identifier") {
                        aliases.set(ch.text.trim(), sc);
                        break;
                    }
                }
            }
        }
    },
    bash(n, specs) {
        if (n.type !== "command")
            return;
        const cmdNode = n.childForFieldName?.("name");
        const cmd = cmdNode?.text?.trim();
        if (!cmd)
            return;
        // Direct script invocation: `./script.sh`, `../util.sh`, `${DIR}/helper.sh`
        const cleanedCmd = BREADTH_UNQUOTE(cmd).replace(/^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*)\//, "./").trim();
        if ((cleanedCmd.startsWith("./") || cleanedCmd.startsWith("../")) && /\.(?:sh|bash|zsh)$/i.test(cleanedCmd)) {
            specs.push(cleanedCmd);
            return;
        }
        const isSource = cmd === "source" || cmd === ".";
        const isShellExec = cmd === "bash" || cmd === "sh" || cmd === "zsh";
        if (!isSource && !isShellExec)
            return;
        for (let i = 0; i < n.namedChildCount; i++) {
            const ch = n.namedChild(i);
            if (!ch || ch.type === "command_name")
                continue;
            const raw = firstBreadthDesc(ch, "string_content")?.text ?? BREADTH_UNQUOTE(ch.text);
            const cleaned = raw.replace(/^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*)\//, "./").trim();
            if (cleaned && !cleaned.startsWith("-")) {
                if (isSource || cleaned.startsWith("./") || cleaned.startsWith("../") || /\.(?:sh|bash|zsh)$/i.test(cleaned)) {
                    specs.push(cleaned);
                }
                break;
            }
        }
    },
    hcl(n, specs, _aliases, assetSpecs) {
        if (n.type === "function_call") {
            extractHclAssetFunctionCall(n, assetSpecs);
            return;
        }
        if (n.type === "block")
            extractHclModuleSourceAttr(n, specs);
    },
    proto(n, specs) {
        if (n.type !== "import")
            return;
        const pathNode = n.childForFieldName?.("path") ?? firstBreadthDesc(n, "string");
        const p = pathNode ? BREADTH_UNQUOTE(pathNode.text) : null;
        if (p)
            specs.push(p);
    },
    haskell(n, specs, aliases) {
        if (n.type !== "import")
            return;
        const mod = n.childForFieldName?.("module")?.text?.trim();
        if (!mod)
            return;
        specs.push(mod);
        const alias = n.childForFieldName?.("alias")?.text?.trim();
        if (alias && aliases)
            aliases.set(alias, mod);
    },
    gleam(n, specs, aliases) {
        if (n.type !== "import")
            return;
        const mod = n.childForFieldName?.("module")?.text?.trim();
        if (!mod)
            return;
        specs.push(mod);
        if (aliases) {
            const aliasNode = n.childForFieldName?.("alias");
            const aliasName = aliasNode?.text?.trim() || mod.split("/").pop();
            if (aliasName)
                aliases.set(aliasName, mod);
        }
    },
};

function visitBreadthImportNode(handler, n, specs, aliases, linesOut, assetSpecs) {
    if (handler) {
        const before = specs.length;
        handler(n, specs, aliases, assetSpecs);
        if (linesOut && specs.length > before) {
            const ln = n.startPosition.row + 1;
            for (let k = before; k < specs.length; k++)
                linesOut.push(ln);
        }
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++)
        visitBreadthImportNode(handler, n.namedChild(i), specs, aliases, linesOut, assetSpecs);
}

function extractSqlAndGraphqlTextImports(langName, source, specs, specLines) {
    if (!source || (langName !== "sql" && langName !== "graphql"))
        return;
    const lines = source.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line)
            continue;
        if (langName === "sql") {
            const psqlM = /^\\ir?\s+['"]?([^\s'";]+)['"]?/i.exec(line);
            if (psqlM) {
                specs.push(psqlM[1]);
                specLines.push(i + 1);
                continue;
            }
            const mysqlM = /^SOURCE\s+['"]?([^\s'";]+)['"]?\s*;?$/i.exec(line);
            if (mysqlM) {
                specs.push(mysqlM[1]);
                specLines.push(i + 1);
            }
        }
        else if (langName === "graphql") {
            const gqlM = /^#\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/.exec(line);
            if (gqlM) {
                specs.push(gqlM[1].trim());
                specLines.push(i + 1);
            }
        }
    }
}

function extractBreadthImports(langName, root, rel, rawEdges, importAliases, source = "") {
    const specs = [];
    const specLines = [];
    const assetSpecs = [];
    visitBreadthImportNode(BREADTH_IMPORT_HANDLERS[langName] ?? null, root, specs, importAliases, specLines, assetSpecs);
    extractSqlAndGraphqlTextImports(langName, source, specs, specLines);
    const seen = new Set();
    for (let i = 0; i < specs.length; i++) {
        const specifier = specs[i];
        if (!seen.has(specifier)) {
            seen.add(specifier);
            rawEdges.push({ source: rel, relation: "imports", specifier, file: rel, line: specLines[i] ?? 1 });
        }
    }
    for (let i = 0; i < assetSpecs.length; i++) {
        const item = assetSpecs[i];
        rawEdges.push({
            source: rel,
            relation: "asset_link",
            specifier: item.spec,
            rawRef: item.spec,
            refKind: item.refKind,
            optionalAsset: true,
            file: rel,
            line: item.line,
        });
    }
}

const FN_BOUNDARY_NODES = new Set([
    "function_definition", "function_declaration", "method_declaration", "method_definition",
    "method", "singleton_method", "function_signature", "function_body", "lambda_expression",
]);

function findFirstChildIdentText(node) {
    for (let i = 0; i < node.namedChildCount; i++) {
        const ch = node.namedChild(i);
        if (ch?.type === "identifier")
            return ch.text.trim();
    }
    return null;
}

function findRustEnclosingOwner(defKind, scopeNode, defNode) {
    if (defKind !== "function" && defKind !== "method")
        return null;
    for (let p = defNode?.parent; p; p = p.parent) {
        if (p.type === "function_item" || p.type === "function_signature_item") {
            if (p.startIndex !== scopeNode?.startIndex)
                return null;
            continue;
        }
        if (p.type === "impl_item")
            return firstBreadthDesc(p.childForFieldName?.("type"), "type_identifier")?.text ?? null;
        if (p.type === "trait_item")
            return p.childForFieldName?.("name")?.text ?? null;
    }
    return null;
}

function findAncestorNamedOwner(defNode, stopTypes, containerTypes) {
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        if (stopTypes?.has(cur.type))
            break;
        if (containerTypes.has(cur.type))
            return cur.childForFieldName?.("name")?.text?.trim() ?? null;
    }
    return null;
}

const SPECIAL_OWNER_STOP = new Set(["method", "singleton_method"]);
const OBJC_CONTAINER_TYPES = new Set(["class_interface", "class_implementation", "protocol_declaration"]);
const ZIG_CONTAINER_TYPES = new Set(["struct_declaration", "enum_declaration", "union_declaration"]);

function findObjcEnclosingOwner(defNode) {
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        if (OBJC_CONTAINER_TYPES.has(cur.type))
            return findFirstChildIdentText(cur);
    }
    return null;
}

function findRubyEnclosingOwner(defNode) {
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        if (SPECIAL_OWNER_STOP.has(cur.type))
            break;
        if (cur.type === "class" || cur.type === "module")
            return rubyNodeConstName(cur.childForFieldName?.("name"));
    }
    return null;
}

function findZigEnclosingOwner(defNode) {
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        if (FN_BOUNDARY_NODES.has(cur.type))
            break;
        if (ZIG_CONTAINER_TYPES.has(cur.type))
            return cur.parent?.type === "variable_declaration" ? findFirstChildIdentText(cur.parent) : null;
    }
    return null;
}

function findOcamlOrProtoEnclosingOwner(langName, defNode) {
    if (langName === "proto") {
        for (let cur = defNode?.parent; cur; cur = cur.parent) {
            if (cur.type === "service")
                return firstBreadthDesc(cur, "service_name")?.text?.trim() ?? null;
        }
        return null;
    }
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        if (cur.type === "class_binding" || cur.type === "class_type_binding")
            return firstBreadthDesc(cur, "class_name")?.text?.trim()
                ?? firstBreadthDesc(cur, "class_type_name")?.text?.trim() ?? null;
    }
    return null;
}

const SPECIAL_OWNER_FINDERS = {
    objc: findObjcEnclosingOwner,
    dart: findDartEnclosingOwner,
    ruby: findRubyEnclosingOwner,
    zig: findZigEnclosingOwner,
    elixir: findElixirEnclosingOwner,
};

function findSpecialLangEnclosingOwner(langName, defNode) {
    const finder = SPECIAL_OWNER_FINDERS[langName];
    if (finder)
        return finder(defNode);
    if (langName === "ocaml" || langName === "ocaml_interface" || langName === "proto")
        return findOcamlOrProtoEnclosingOwner(langName, defNode);
    return null;
}

function findDartEnclosingOwner(defNode) {
    const dartContainers = new Set(["class_definition", "enum_declaration", "extension_declaration"]);
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        if (cur.type === "function_body")
            break;
        if (dartContainers.has(cur.type))
            return cur.childForFieldName?.("name")?.text?.trim() ?? null;
        if (cur.type === "mixin_declaration")
            return findFirstChildIdentText(cur);
    }
    return null;
}

function findElixirEnclosingOwner(defNode) {
    const modTargets = new Set(["defmodule", "defprotocol", "defimpl"]);
    for (let cur = defNode?.parent; cur; cur = cur.parent) {
        if (cur.type !== "call")
            continue;
        const tgt = cur.childForFieldName?.("target")?.text?.trim();
        if (modTargets.has(tgt))
            return firstBreadthDesc(firstBreadthDesc(cur, "arguments"), "alias")?.text?.trim() ?? null;
    }
    return null;
}

const ENCLOSING_OWNER_CONTAINERS = {
    c_sharp: new Set(["class_declaration", "struct_declaration", "record_declaration", "interface_declaration"]),
    scala: new Set(["class_definition", "object_definition", "trait_definition", "enum_definition"]),
    solidity: new Set(["contract_declaration", "interface_declaration", "library_declaration"]),
};

const MEMBER_DEF_KINDS = new Set(["function", "method", "property", "variable", "constant"]);

function genericEnclosingOwner(langName, defKind, scopeNode, defNode) {
    if (langName === "rust")
        return findRustEnclosingOwner(defKind, scopeNode, defNode);
    if (!MEMBER_DEF_KINDS.has(defKind))
        return null;
    if (langName === "cpp" || langName === "cuda")
        return cppEnclosingOwner(defKind, defNode, scopeNode);
    const simpleContainers = ENCLOSING_OWNER_CONTAINERS[langName];
    if (simpleContainers)
        return findAncestorNamedOwner(defNode, FN_BOUNDARY_NODES, simpleContainers);
    return findSpecialLangEnclosingOwner(langName, defNode);
}

const FIELD_QUAL_LANGS = new Set(["zig", "gleam", "scala"]);

function rawMemberQualifierForLang(langName, parent) {
    if (parent.type === "qualified" && langName === "haskell")
        return parent.childForFieldName?.("module")?.text?.trim() ?? null;
    if (parent.type === "value_path" && (langName === "ocaml" || langName === "ocaml_interface"))
        return firstBreadthDesc(parent, "module_path")?.text?.trim() ?? null;
    if (parent.type === "message_expression" && langName === "objc") {
        const recv = parent.childForFieldName?.("receiver");
        return recv?.type === "identifier" && recv.text !== "self" && recv.text !== "super" ? recv.text.trim() : null;
    }
    if (parent.type === "member_expression" && langName === "solidity") {
        const obj = parent.childForFieldName?.("object");
        return obj?.type === "identifier" && obj.text !== "this" && obj.text !== "super" ? obj.text.trim() : null;
    }
    return null;
}

function rawQualifierForCallNode(langName, parent) {
    if (parent.type === "qualified_identifier")
        return parent.childForFieldName?.("scope")?.text?.replace(/<[^>]*>/g, "").trim() ?? null;
    if (parent.type === "dot" && langName === "elixir")
        return parent.childForFieldName?.("left")?.text?.trim() ?? null;
    if (parent.type === "sym_lit" && langName === "clojure")
        return parent.childForFieldName?.("namespace")?.text?.trim() ?? null;
    if ((parent.type === "field_expression" || parent.type === "field_access") && FIELD_QUAL_LANGS.has(langName)) {
        const recv = parent.childForFieldName?.("value") ?? parent.childForFieldName?.("record") ?? parent.namedChild?.(0);
        return recv?.type === "identifier" ? recv.text.trim() : null;
    }
    return rawMemberQualifierForLang(langName, parent);
}

function extractGenericCallQualifier(langName, nameNode, importAliases) {
    const parent = nameNode?.parent;
    if (!parent)
        return null;
    const rawQual = rawQualifierForCallNode(langName, parent);
    if (!rawQual)
        return null;
    const aliased = importAliases?.get?.(rawQual) ?? null;
    const ownerShort = rawQual.includes("::") ? rawQual.split("::").pop() : rawQual;
    return aliased ? { qualifier: ownerShort, viaAlias: aliased } : { qualifier: ownerShort };
}

const BASH_BUILTIN_CMDS = new Set([
    ".", "source", "echo", "printf", "exit", "return", "set", "unset", "cd", "pwd",
    "export", "local", "declare", "readonly", "typeset", "test", "[", "[[", "true", "false",
    "shift", "eval", "exec", "trap", "wait", "read", "command", "builtin", "type", "hash",
]);

function recordMatchedTagDef(cap, defKey, langName, isHeaderFile, mkDef, defNameAt) {
    const defKind = KIND[defKey.slice("definition.".length)] ?? "function";
    let isDecl = langName === "objc" && cap[defKey]?.type === "method_declaration";
    const isCppLang = langName === "c" || langName === "cpp" || langName === "cuda";
    if (isCppLang && (defKind === "function" || defKind === "method")) {
        const role = classifyCCppFnNode(cap[defKey]);
        if (role === null || (role === "proto" && !isHeaderFile))
            return;
        if (role === "proto")
            isDecl = true;
    }
    defNameAt.add(cap.name.startIndex);
    const scopeNode = defScope(cap[defKey], langName);
    const owner = genericEnclosingOwner(langName, defKind, scopeNode, cap[defKey]);
    mkDef(cap.name.text, defKind, scopeNode, owner, isDecl ? { declaration: true } : null);
}

const TAG_REF_CAPTURE_KEYS = ["reference.class", "reference.interface", "reference.implementation", "reference.module"];

function collectTagQueryMatches(query, root, rel, mkDef, langName, isHeaderFile) {
    const defNameAt = new Set();
    const ignoreRanges = [];
    const calls = [];
    const seenCallAt = new Set();
    const refs = [];
    const seenRefAt = new Set();
    for (const m of query.matches(root)) {
        const cap = {};
        for (const c of m.captures) {
            if (c.name === "ignore" && c.node)
                ignoreRanges.push({ start: c.node.startIndex, end: c.node.endIndex });
            cap[c.name] = c.node;
        }
        const defKey = Object.keys(cap).find((k) => k.startsWith("definition."));
        if (defKey && cap.name)
            recordMatchedTagDef(cap, defKey, langName, isHeaderFile, mkDef, defNameAt);
        if (("reference.call" in cap || "reference.send" in cap) && cap.name && !seenCallAt.has(cap.name.startIndex)) {
            if (!(langName === "bash" && BASH_BUILTIN_CMDS.has(cap.name.text))) {
                seenCallAt.add(cap.name.startIndex);
                calls.push({ name: cap.name.text, at: cap.name.startIndex, end: cap.name.endIndex, node: cap.name, line: cap.name.startPosition.row + 1 });
            }
        }
        if (TAG_REF_CAPTURE_KEYS.some((k) => k in cap) && cap.name && !seenRefAt.has(cap.name.startIndex)) {
            seenRefAt.add(cap.name.startIndex);
            refs.push({ name: cap.name.text, at: cap.name.startIndex, end: cap.name.endIndex, line: cap.name.startPosition.row + 1 });
        }
    }
    return { defNameAt, ignoreRanges, calls, refs };
}

function selectBreadthCallResolver(langName, contexts, importAliases) {
    if (langName === "rust" && contexts.rustCtx)
        return createRustCallResolver(contexts.rustCtx);
    if ((langName === "c" || langName === "cpp" || langName === "cuda") && contexts.cppCtx)
        return createCppCallResolver(contexts.cppCtx);
    if (langName === "c_sharp" && contexts.csCtx)
        return createCSharpCallResolver(contexts.csCtx, importAliases);
    if (langName === "ruby" && contexts.rubyCtx)
        return createRubyCallResolver(contexts.rubyCtx);
    return null;
}

function tagsExtract(query, root, rel, mkDef, defs, rawEdges, langName, isHeaderFile = false, importAliases = null, contexts = {}) {
    const { defNameAt, ignoreRanges, calls, refs } = collectTagQueryMatches(query, root, rel, mkDef, langName, isHeaderFile);
    const isIgnoredSpan = (at, end) => ignoreRanges.some((r) => at >= r.start && end <= r.end);
    const callResolver = selectBreadthCallResolver(langName, contexts, importAliases);
    for (const c of calls) {
        if (defNameAt.has(c.at) || isIgnoredSpan(c.at, c.end))
            continue;
        const enc = enclosingDef(defs, c.at);
        const meta = callResolver ? callResolver(c.node) : extractGenericCallQualifier(langName, c.node, importAliases);
        rawEdges.push({ source: enc ? enc.id : rel, relation: "calls", file: rel, name: c.name, line: c.line, ...(meta ?? {}) });
    }
    for (const r of refs) {
        if (defNameAt.has(r.at) || isIgnoredSpan(r.at, r.end))
            continue;
        const enc = enclosingDef(defs, r.at);
        if (enc)
            rawEdges.push({ source: enc.id, relation: "references", file: rel, name: r.name, line: r.line });
    }
}

function collectHclBlockLabels(n) {
    const labels = [];
    for (let i = 1; i < n.namedChildCount; i++) {
        const ch = n.namedChild(i);
        if (ch?.type === "string_lit") {
            const txt = firstBreadthDesc(ch, "template_literal")?.text ?? BREADTH_UNQUOTE(ch.text);
            if (txt) labels.push(txt);
        }
    }
    return labels;
}

const HCL_SINGLE_LABEL_KINDS = { module: "module", variable: "variable", output: "constant" };

function extractHclBlockExtras(n, mkDef) {
    if (n.type !== "block")
        return;
    const bt = n.namedChild(0)?.type === "identifier" ? n.namedChild(0).text.trim() : null;
    const labels = collectHclBlockLabels(n);
    if (bt && HCL_SINGLE_LABEL_KINDS[bt] && labels[0]) {
        mkDef(labels[0], HCL_SINGLE_LABEL_KINDS[bt], n);
    }
    else if ((bt === "resource" || bt === "data") && labels.length >= 2) {
        mkDef(`${labels[0]}.${labels[1]}`, "struct", n, labels[0]);
    }
    else if (bt === "locals") {
        const body = firstBreadthDesc(n, "body");
        for (let i = 0; i < (body?.namedChildCount ?? 0); i++) {
            const attr = body.namedChild(i);
            const k = attr?.type === "attribute" ? attr.namedChild(0)?.text?.trim() : null;
            if (k) mkDef(k, "variable", attr);
        }
    }
}

function handleBreadthExtraTypeNode(langName, n, rel, defs, rawEdges) {
    if (langName === "objc" && n.type === "class_interface") {
        const sup = n.childForFieldName?.("superclass")?.text;
        if (sup) pushHeritageEdge(defs, rawEdges, rel, n, "extends", sup);
        for (const id of collectBreadthDesc(firstBreadthDesc(n, "parameterized_arguments"), "identifier"))
            pushHeritageEdge(defs, rawEdges, rel, n, "implements", id.text);
        return;
    }
    if (langName === "scala" && n.type === "extends_clause") {
        for (let i = 0; i < n.namedChildCount; i++) {
            const ch = n.namedChild(i);
            const tid = ch?.type === "type_identifier" ? ch.text : ch?.type === "generic_type" ? firstBreadthDesc(ch, "type_identifier")?.text : null;
            pushHeritageEdge(defs, rawEdges, rel, n, "extends", tid);
        }
        return;
    }
    if (langName === "dart" && (n.type === "superclass" || n.type === "interfaces" || n.type === "mixins")) {
        const relKind = n.type === "superclass" ? "extends" : "implements";
        for (const tid of collectBreadthDesc(n, "type_identifier"))
            pushHeritageEdge(defs, rawEdges, rel, n, relKind, tid.text);
        return;
    }
    if (langName === "graphql" && n.type === "implements_interfaces") {
        for (const nt of collectBreadthDesc(n, "named_type"))
            pushHeritageEdge(defs, rawEdges, rel, n, "implements", firstBreadthDesc(nt, "name")?.text);
    }
}

function handleBreadthExtraNode(langName, n, rel, defs, mkDef, rawEdges) {
    if (langName === "hcl") {
        extractHclBlockExtras(n, mkDef);
        return;
    }
    if (langName === "solidity") {
        if (n.type === "constructor_definition")
            mkDef("constructor", "method", n, enclosingContainerDef(defs, n.startIndex)?.name ?? null);
        else if (n.type === "inheritance_specifier")
            pushHeritageEdge(defs, rawEdges, rel, n, "extends", firstBreadthDesc(n.childForFieldName?.("ancestor") ?? n, "identifier")?.text);
        return;
    }
    handleBreadthExtraTypeNode(langName, n, rel, defs, rawEdges);
}

function visitBreadthExtraNodes(langName, n, rel, defs, mkDef, rawEdges) {
    handleBreadthExtraNode(langName, n, rel, defs, mkDef, rawEdges);
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c)
            visitBreadthExtraNodes(langName, c, rel, defs, mkDef, rawEdges);
    }
}

const BREADTH_EXTRA_TREE_LANGS = new Set(["hcl", "solidity", "objc", "scala", "dart", "graphql"]);

function extractBreadthExtras(langName, root, rel, defs, mkDef, rawEdges) {
    if (langName === "elixir") extractElixirExtras(root, rel, defs, mkDef, rawEdges);
    else if (langName === "ruby") extractRubyExtras(root, rel, defs, mkDef, rawEdges);
    else if (langName === "c_sharp") extractCSharpExtras(root, rel, defs, rawEdges);
    else if (langName === "c" || langName === "cpp" || langName === "cuda") extractCppExtras(root, rel, defs, rawEdges);
    else if (BREADTH_EXTRA_TREE_LANGS.has(langName)) visitBreadthExtraNodes(langName, root, rel, defs, mkDef, rawEdges);
}

const DEF_SUFFIX = /(declaration|definition|_item|_specifier|_decl|_def|_binding)$/;
const KIND_BY_NODE_TYPE = new Map();

function classifyKind(type) {
    if (KIND_BY_NODE_TYPE.has(type))
        return KIND_BY_NODE_TYPE.get(type);
    const t = type.toLowerCase();
    let kind = null;
    if (DEF_SUFFIX.test(t) || /^(class|struct|enum|interface|trait|module|namespace)/.test(t)) {
        if (/method|constructor/.test(t))
            kind = "method";
        else if (/func|function|def\b|subroutine|procedure/.test(t))
            kind = "function";
        else if (/class/.test(t))
            kind = "class";
        else if (/struct|record/.test(t))
            kind = "struct";
        else if (/interface|trait|protocol/.test(t))
            kind = "interface";
        else if (/enum/.test(t))
            kind = "enum";
        else if (/module|namespace|package|mod_/.test(t))
            kind = "module";
        else if (/const/.test(t))
            kind = "constant";
        else if (/type|alias/.test(t))
            kind = "type";
        else if (/(^|_)(val|var|let|field|property)/.test(t))
            kind = "variable";
    }
    KIND_BY_NODE_TYPE.set(type, kind);
    return kind;
}

function nodeName(node) {
    const byField = node.childForFieldName?.("name");
    if (byField?.text)
        return byField.text;
    const stack = [{ n: node, d: 0 }];
    let visited = 0;
    for (let qi = 0; qi < stack.length && visited < 12; qi++, visited++) {
        const cur = stack[qi];
        const { n, d } = cur;
        if (d > 0 && /identifier|name/.test(n.type) && n.text && !n.text.includes("\n"))
            return n.text;
        if (d < 3)
            for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
                const c = n.namedChild?.(i);
                if (c)
                    stack.push({ n: c, d: d + 1 });
            }
    }
    return null;
}

function walkExtract(root, mkDef) {
    const visit = (n) => {
        const kind = classifyKind(n.type);
        if (kind) {
            const name = nodeName(n);
            if (name)
                mkDef(name, kind, n);
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
            const c = n.namedChild?.(i);
            if (c)
                visit(c);
        }
    };
    visit(root);
}
