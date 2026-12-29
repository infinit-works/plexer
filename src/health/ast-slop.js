/** Finds likely bugs and needless complexity in one file, from its syntax tree. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { inspectSyntaxErrorsSync, isKnownGrammarFalseSyntaxError } from "../graph/ast-guard.js";
import { grammarNameOf, grammarOf, parseWasm } from "../graph/grammars.js";
import { normalizeLuauForParse } from "../graph/luau/normalize.js";
import {
    analyzeFunctionBodyMetrics,
    BLOCK_TYPES,
    COMMENT_TYPES,
    extractCommentOnlyLines,
    FN_TYPES,
    getExecutableStatements,
    getFnName,
    IDENT_REF_TYPES,
    nodeSlice,
    recordCommentRange,
    spanTouchesLines,
    TERMINATOR_TYPES,
    walkTreeCursor,
} from "./ast-cursor.js";
import { isWithinRoot } from "../util/fs.js";
import { parseJsonc } from "../util/jsonc.js";
import { fileReader } from "../util/spans.js";
import { findFastHelperReinvention } from "./clones.js";
import { classifyZone, normPath } from "./store.js";

const BUILTIN_NODE_MODULES = new Set(
    builtinModules.flatMap((m) => (m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`])),
);
const VIRTUAL_SPEC_RE = /^(?:node:|bun:|deno:|virtual:|cloudflare:|jsr:|npm:|https?:)/i;
const SIDECAR_HOST_MODULES = new Set(["sidecar_sdk"]);
const SIDECAR_PATH_RE = /(?:^|\/)sidecars?\//i;
const PKG_DEPS_CACHE = new Map();
const LANG_ALIASES = {
    js: "typescript",
    javascript: "typescript",
    mjs: "typescript",
    cjs: "typescript",
    ts: "typescript",
    typescript: "typescript",
    jsx: "tsx",
    tsx: "tsx",
    py: "python",
    python: "python",
};

export function isSidecarPath(filePath) {
    return SIDECAR_PATH_RE.test(filePath || "");
}

export function isCliOutputPath(filePath) {
    return CLI_OUTPUT_PATH_RE.test(filePath || "");
}

export function isVirtualOrHostDep(spec, pkg, filePath) {
    return (
        VIRTUAL_SPEC_RE.test(spec || "") ||
        BUILTIN_NODE_MODULES.has(pkg) ||
        BUILTIN_NODE_MODULES.has(spec) ||
        (SIDECAR_HOST_MODULES.has(pkg) && isSidecarPath(filePath))
    );
}

const resolveWasmName = (filePath, lang) =>
    lang ? (LANG_ALIASES[String(lang).toLowerCase()] ?? String(lang).toLowerCase()) : grammarNameOf(filePath);

export function parseAstSync(filePath, content, langOverride = null) {
    const wasm = resolveWasmName(filePath, langOverride);
    const language = grammarOf(wasm);
    if (!language) return null;
    const root = parseWasm(language, wasm === "luau" ? normalizeLuauForParse(content) : content, wasm);
    return root ? { root, wasm } : null;
}

const emit = (findings, rule, category, severity, file, line, endLine, symbol, message) =>
    findings.push({ rule, category, severity, file, line, endLine, symbol, message });

function normalizeTouchedLines(touchedLines) {
    if (!touchedLines) return null;
    if (touchedLines instanceof Set) return touchedLines.size > 0 ? touchedLines : null;
    if (!Array.isArray(touchedLines)) return null;
    const set = new Set();
    for (const item of touchedLines) {
        if (typeof item === "number" && Number.isFinite(item)) set.add(item);
        else if (item && typeof item === "object" && Number.isFinite(item.start)) {
            const s = Math.max(1, Math.floor(item.start)),
                e = Math.max(s, Math.floor(item.end ?? s));
            for (let ln = s; ln <= e; ln++) set.add(ln);
        }
    }
    return set.size > 0 ? set : null;
}

const HASH_COMMENT_LANGS = new Set([
    "python",
    "ruby",
    "bash",
    "sh",
    "yaml",
    "toml",
    "dockerfile",
    "r",
    "perl",
    "elixir",
]);
const HASH_COMMENT_EXT_RE = /\.(?:py|pyi|rb|sh|bash|zsh|fish|ya?ml|toml|r|pl|pm|ex|exs|mk|conf|ini)$/i;
const DASH_COMMENT_LANGS = new Set(["lua", "luau", "sql", "haskell", "ada", "elm"]);
const DASH_COMMENT_EXT_RE = /\.(?:luau?|sql|hs|adb|ads|elm)$/i;
const CATCH_TYPES = new Set(["catch_clause", "except_clause", "rescue", "catch"]);
const CLI_OUTPUT_PATH_RE =
    /(?:^|\/|-|_)(?:cli|bin|scripts|format|render|print|cmd|bench|viz|serve|daemon|mcp|sidecar)(?:[./_-]|$)/i;
const DEBUG_CALL_QUICK_RE = /console\.(?:log|debug|trace)|pdb\.set_trace|breakpoint|dbg!/;
const BLOCK_TERM_QUICK_RE = /\b(?:return|throw|break|continue|raise)\b/;
const BIN_TAUTOLOGY_QUICK_RE = /===|==|&&|\|\|/;
const DIRECT_CALL_NAME_RE = /^([A-Za-z_$][\w$]*)\s*\(/;
const VALID_NPM_PKG_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

function singleLineCommentReForLang(filePath, wasm) {
    const w = String(wasm || "").toLowerCase();
    if (HASH_COMMENT_LANGS.has(w) || (!w && HASH_COMMENT_EXT_RE.test(filePath || ""))) return /^#(?!!)/;
    if (DASH_COMMENT_LANGS.has(w) || (!w && DASH_COMMENT_EXT_RE.test(filePath || ""))) return /^--/;
    return /^\/\//;
}

export function normalizeAstNodeText(node, content = null) {
    if (!node) return "";
    const text = typeof content === "string" ? content.slice(node.startIndex, node.endIndex) : String(node.text || "");
    if (!text) return "";
    const base = node.startIndex ?? 0;
    const spans = [];
    const stack = [node];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        if (COMMENT_TYPES.has(cur.type)) {
            const s = (cur.startIndex ?? base) - base,
                e = (cur.endIndex ?? base) - base;
            if (s >= 0 && e > s && e <= text.length) spans.push([s, e]);
            continue;
        }
        for (let i = (cur.childCount || 0) - 1; i >= 0; i--) stack.push(cur.child(i));
    }
    if (spans.length === 0) return text.replace(/\s+/g, " ").trim();
    spans.sort((a, b) => a[0] - b[0]);
    let out = "",
        pos = 0;
    for (const [s, e] of spans) {
        if (s > pos) out += text.slice(pos, s);
        if (e > pos) pos = e;
    }
    if (pos < text.length) out += text.slice(pos);
    return out.replace(/\s+/g, " ").trim();
}

/** Names that a `deno*.json` in `dir` maps to packages. */
function readDenoImports(dir) {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter((name) => /^deno.*\.jsonc?$/.test(name))
        .flatMap((name) => {
            try {
                return Object.keys(parseJsonc(readFileSync(join(dir, name), "utf8"))?.imports ?? {});
            } catch {
                return []; /* being edited */
            }
        });
}

function readSinglePackageDeps(pkgPath) {
    if (!existsSync(pkgPath)) return null;
    const cached = PKG_DEPS_CACHE.get(pkgPath);
    try {
        const raw = readFileSync(pkgPath, "utf8");
        if (cached && cached.raw === raw) return cached.deps;
        const pkg = JSON.parse(raw);
        const deps = new Set([
            ...(pkg.name ? [pkg.name] : []),
            ...["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((k) =>
                Object.keys(pkg[k] ?? {}),
            ),
        ]);
        PKG_DEPS_CACHE.set(pkgPath, { raw, deps });
        return deps;
    } catch (err) {
        if (err instanceof SyntaxError || (err && typeof err === "object" && "code" in err)) return null;
        throw err;
    }
}

export function collectDeclaredNpmDeps(repoRoot, relFile = null) {
    if (!repoRoot) return null;
    const absRoot = resolve(repoRoot);
    if (!relFile) return readSinglePackageDeps(join(absRoot, "package.json"));
    let merged = null;
    let cur = dirname(resolve(absRoot, normPath(relFile)));
    const seenDirs = new Set();
    while (cur.startsWith(absRoot) && !seenDirs.has(cur)) {
        seenDirs.add(cur);
        const pkgDeps = readSinglePackageDeps(join(cur, "package.json"));
        if (pkgDeps) {
            if (!merged) merged = new Set(pkgDeps);
            else for (const d of pkgDeps) merged.add(d);
        }
        for (const name of readDenoImports(cur)) (merged ??= new Set()).add(name);
        if (cur === absRoot) break;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return merged;
}

export function barePackageName(spec) {
    if (!spec || /^(?:[./#]|https?:|file:)/.test(spec)) return null;
    const parts = spec.split("/");
    const pkg = spec.startsWith("@") ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null) : parts[0];
    return pkg && VALID_NPM_PKG_RE.test(pkg) ? pkg : null;
}

function recordSyntaxErrorNode(filePath, node, touchedSet, reported, findings) {
    const rawText = String(node.text || "");
    if (isKnownGrammarFalseSyntaxError(filePath, node, rawText)) return;
    const startLine = (node.startPosition?.row ?? 0) + 1;
    const endLine = (node.endPosition?.row ?? startLine - 1) + 1;
    if (
        (touchedSet && !spanTouchesLines(Math.max(1, startLine - 1), endLine + 1, touchedSet)) ||
        reported.has(startLine)
    )
        return;
    reported.add(startLine);
    const snippet = rawText.replace(/\s+/g, " ").trim().slice(0, 60);
    emit(
        findings,
        "syntax_error",
        "slop_correctness",
        "critical",
        filePath,
        startLine,
        endLine,
        null,
        `Syntax error${snippet ? ` near \`${snippet}\`` : ""}.`,
    );
}

export function checkSyntaxErrors(filePath, root, touchedSet, findings, content = null) {
    if (!root?.hasError || /\.zsh$/i.test(filePath || "")) return; // zsh is read with the grammar for bash
    if (typeof content === "string" && /\.(?:rs|luau?)$/i.test(filePath || "")) {
        const verified = inspectSyntaxErrorsSync(filePath, content);
        if (verified && verified.errorCount === 0) return;
    }
    const reported = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (node.type === "ERROR" || node.isError || node.isMissing) {
            recordSyntaxErrorNode(filePath, node, touchedSet, reported, findings);
            continue;
        }
        for (let i = (node.childCount || 0) - 1; i >= 0; i--) stack.push(node.child(i));
    }
}

const pushBinding = (bindings, node, name = node?.text) => {
    if (name) bindings.push({ name, line: (node.startPosition?.row ?? 0) + 1, startIndex: node.startIndex });
};

function extractJsTsImportBindings(importNode) {
    const bindings = [];
    const src = importNode.childForFieldName?.("source");
    const specifier = src ? String(src.text || "").replace(/^["'`]|["'`]$/g, "") : "";
    let clause = null;
    for (let i = 0, n = importNode.namedChildCount || 0; i < n; i++) {
        const ch = importNode.namedChild(i);
        if (ch?.type === "import_clause") {
            clause = ch;
            break;
        }
    }
    if (!clause) return { specifier, bindings, isSideEffect: true };
    const walk = (n) => {
        if (!n) return;
        if (n.type === "identifier" && n.parent?.type === "import_clause") return pushBinding(bindings, n);
        if (n.type === "namespace_import") return pushBinding(bindings, n.namedChild(n.namedChildCount - 1));
        if (n.type === "import_specifier")
            return pushBinding(
                bindings,
                n.childForFieldName?.("alias") ?? n.childForFieldName?.("name") ?? n.namedChild(0),
            );
        for (let i = 0, c = n.namedChildCount || 0; i < c; i++) walk(n.namedChild(i));
    };
    walk(clause);
    return { specifier, bindings, isSideEffect: false };
}

function extractPythonImportBindings(importNode) {
    const bindings = [];
    const isFrom = importNode.type === "import_from_statement";
    const mod = isFrom ? importNode.childForFieldName?.("module_name") : null;
    if (mod?.text === "__future__") return { specifier: "__future__", bindings, isSideEffect: true };
    let isRelative = Boolean(mod?.text?.startsWith("."));
    for (let i = 0, n = importNode.namedChildCount || 0; i < n; i++) {
        const ch = importNode.namedChild(i);
        const isModNode = Boolean(mod && ch && ch.startIndex === mod.startIndex && ch.endIndex === mod.endIndex);
        if (ch?.type === "relative_import") {
            isRelative = true;
            continue;
        }
        if (!ch || isModNode || ch.type === "wildcard_import") continue;
        if (ch.type === "aliased_import") {
            const orig = ch.childForFieldName?.("name")?.text;
            const aliasNode = ch.childForFieldName?.("alias");
            if (aliasNode?.text) {
                bindings.push({
                    name: aliasNode.text,
                    line: (aliasNode.startPosition?.row ?? 0) + 1,
                    startIndex: aliasNode.startIndex,
                    isExplicitReexport: Boolean(orig && orig === aliasNode.text),
                });
            }
        } else if (ch.type === "dotted_name" || (isFrom && ch.type === "identifier")) {
            const parts = ch.text.split(".");
            pushBinding(bindings, ch, isFrom ? parts[parts.length - 1] : parts[0]);
        }
    }
    return { specifier: mod?.text ?? "", bindings, isSideEffect: false, isRelative };
}

function collectPythonReexportedNames(root, content) {
    const exported = new Set();
    const allRe = /\b__all__\s*(?:\+?=)\s*[\[(]([\s\S]*?)[\])]/g;
    for (const m of String(content || "").matchAll(allRe)) {
        for (const s of m[1].matchAll(/["']([A-Za-z_][A-Za-z0-9_]*)["']/g)) exported.add(s[1]);
    }
    let hasTopLevelDef = false;
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const t = root.namedChild(i)?.type;
        if (t === "function_definition" || t === "class_definition" || t === "decorated_definition") {
            hasTopLevelDef = true;
            break;
        }
    }
    return { exported, isPureFacade: !hasTopLevelDef };
}

function recordUsedName(cursor, type, content, usedNames) {
    if (IDENT_REF_TYPES.has(type)) usedNames.add(content.slice(cursor.startIndex, cursor.endIndex));
    else if (COMMENT_TYPES.has(type)) {
        const cText = content.slice(cursor.startIndex, cursor.endIndex);
        if (cText.includes("@")) for (const m of cText.match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? []) usedNames.add(m);
    }
}

function checkImportsAndPhantomDeps(
    filePath,
    root,
    wasm,
    content,
    {
        touchedSet,
        fastGuard = false,
        repoRoot,
        declaredDeps,
        skipPhantomDeps = false,
        precomputedUsedNames = null,
        findings,
    },
) {
    const imports = [];
    let anyTouched = false;
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const ch = root.namedChild(i);
        if (!ch || (ch.type !== "import_statement" && ch.type !== "import_from_statement")) continue;
        const startLine = (ch.startPosition?.row ?? 0) + 1;
        const endLine = (ch.endPosition?.row ?? startLine - 1) + 1;
        const touches = !touchedSet || spanTouchesLines(startLine, endLine, touchedSet);
        if (touches) anyTouched = true;
        if (fastGuard && !touches) continue;
        imports.push({
            node: ch,
            startLine,
            endLine,
            ...(wasm === "python" ? extractPythonImportBindings(ch) : extractJsTsImportBindings(ch)),
        });
    }
    if (imports.length === 0 || (touchedSet && !anyTouched)) return;

    let usedNames = precomputedUsedNames;
    if (!usedNames) {
        usedNames = new Set();
        walkTreeCursor(root, (cursor) => {
            const t = cursor.nodeType;
            if (t === "import_statement" || t === "import_from_statement") return true;
            recordUsedName(cursor, t, content, usedNames);
            return false;
        });
    }
    const deps = skipPhantomDeps
        ? null
        : (declaredDeps ??
          (wasm === "typescript" || wasm === "tsx" ? collectDeclaredNpmDeps(repoRoot, filePath) : null));
    const pyReexport = wasm === "python" ? collectPythonReexportedNames(root, content) : null;
    const impZone = classifyZone(filePath);
    for (const imp of imports) {
        if (touchedSet && !spanTouchesLines(imp.startLine, imp.endLine, touchedSet)) continue;
        if (deps && imp.specifier && (wasm === "typescript" || wasm === "tsx")) {
            const pkg = barePackageName(imp.specifier);
            if (
                pkg &&
                !isVirtualOrHostDep(imp.specifier, pkg, filePath) &&
                !deps.has(pkg) &&
                !deps.has(`@types/${pkg}`)
            ) {
                emit(
                    findings,
                    "phantom_dep",
                    "integrity_tests",
                    "high",
                    filePath,
                    imp.startLine,
                    imp.endLine,
                    pkg,
                    `Import \`${imp.specifier}\` references package \`${pkg}\` not declared in package.json.`,
                );
            }
        }
        if (imp.isSideEffect) continue;
        const isPyFacadeFrom = Boolean(
            pyReexport?.isPureFacade && imp.node?.type === "import_from_statement" && imp.isRelative,
        );
        for (const b of imp.bindings) {
            if (!b.name || b.name.startsWith("_")) continue;
            if (b.name === "React" && (wasm === "tsx" || /\.[jt]sx$/.test(filePath))) continue;
            if (b.isExplicitReexport || pyReexport?.exported.has(b.name) || isPyFacadeFrom) continue;
            if (!usedNames.has(b.name)) {
                emit(
                    findings,
                    "unused_import",
                    "dead_code",
                    impZone === "production" ? "medium" : "low",
                    filePath,
                    b.line,
                    b.line,
                    b.name,
                    `Unused import \`${b.name}\`${imp.specifier ? ` from "${imp.specifier}"` : ""}.`,
                );
            }
        }
    }
}

const LOG_CALLEE_RE =
    /^(?:console\.(?:log|warn|error|debug|info|trace)|logger\.(?:log|warn|error|debug|info)|log\.(?:warn|error|debug|info|println|printf)|logging\.(?:warning|error|debug|info|exception)|print|println)$/i;
const TRIVIAL_FALLBACK_VALS = new Set([
    "null",
    "undefined",
    "false",
    "true",
    "0",
    "''",
    '""',
    "``",
    "[]",
    "{}",
    "None",
    "False",
]);
const ERROR_NARROW_RE = /\b(?:instanceof|typeof|isinstance|is\s+not|code|name|status|errno|syscall|message)\b/;
const SAFE_PROBE_TRY_RE =
    /\b(?:JSON\.parse|parseJsonc|parseJson|parseYaml|parseToml|readFileSync|readFile|statSync|lstatSync|realpathSync|readdirSync|accessSync|existsSync|execFileSync|execSync|spawnSync|decodeURIComponent|new\s+URL|new\s+RegExp|require\s*\(|import\s*\(|openSqliteStore|getAllSqliteMeta|getSqliteMeta|prepareStmt|readJson|tryRealpath|loadGraph|loadCache|fetch\s*\(|querySqlite|stat\s*\()\b/;
const CLEANUP_TRY_RE = /\b(?:rmSync|unlinkSync|rmdirSync|close|destroy|delete|kill|abort)\b/;
const TEST_OR_BENCH_CATCH_SKIP_RE =
    /(?:^|\/)(?:tests?|__tests__|spec|benchmarks?)\/|(?:^|\/)test_[^/]+\.[^/]+$|[_.-](?:test|spec)\.[^/]+$/i;
const WORKSPACE_PKG_PREFIX_RE = /^(?:crates|packages|apps|services|libs|modules|workspaces)\/([^/]+)\//i;
const WORKSPACE_MANIFEST_FILES = ["Cargo.toml", "package.json", "go.mod", "pyproject.toml"];
const CROSS_PACKAGE_REINVENTION_MAX_LINES = 25;
const REINVENTION_TARGET_RE = /\bin\s+([^\s:]+):L\d+/;

function resolveWorkspacePackageScope(relFile, repoRoot) {
    const rel = normPath(relFile || "");
    if (!rel) return null;
    const prefixHit = WORKSPACE_PKG_PREFIX_RE.exec(rel);
    if (prefixHit) return prefixHit[0].toLowerCase();
    if (!repoRoot) return null;
    const absRoot = resolve(repoRoot);
    let cur = dirname(resolve(absRoot, rel));
    while (isWithinRoot(cur, absRoot) && cur !== absRoot) {
        for (const manifest of WORKSPACE_MANIFEST_FILES) {
            if (existsSync(join(cur, manifest))) {
                const sub = relative(absRoot, cur).replace(/\\/g, "/");
                return sub ? `${sub.toLowerCase()}/` : null;
            }
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return null;
}

function filterHelperReinventionFindings(normFile, items, repoRoot) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const srcScope = resolveWorkspacePackageScope(normFile, repoRoot);
    return items.filter((item) => {
        const spanLines = Math.max(1, (item.endLine ?? item.line ?? 1) - (item.line ?? 1) + 1);
        const targetFile = REINVENTION_TARGET_RE.exec(item.message || "")?.[1] ?? null;
        if (!targetFile) return true;
        const targetScope = resolveWorkspacePackageScope(targetFile, repoRoot);
        if ((srcScope || targetScope) && srcScope !== targetScope && spanLines <= CROSS_PACKAGE_REINVENTION_MAX_LINES)
            return false;
        return true;
    });
}

function isLogStatement(stmt) {
    if (stmt?.type !== "expression_statement") return false;
    const expr = stmt.namedChild(0);
    if (expr?.type !== "call_expression" && expr?.type !== "call") return false;
    const fn = expr.childForFieldName?.("function") ?? expr.namedChild(0);
    return Boolean(fn?.text && LOG_CALLEE_RE.test(fn.text.trim()));
}

function findCatchBody(catchNode) {
    const direct = catchNode.childForFieldName?.("body");
    if (direct) return direct;
    for (let i = 0, n = catchNode.namedChildCount || 0; i < n; i++) {
        const ch = catchNode.namedChild(i);
        if (BLOCK_TYPES.has(ch?.type)) return ch;
    }
    return null;
}

function checkCatchFallbackReturn(
    filePath,
    catchNode,
    body,
    tryBlock,
    retStmt,
    { content, startLine, endLine, findings },
) {
    const bodyText = nodeSlice(body, content);
    const emptyRet = catchNode.type === "except_clause" || /\.py[iw]?$/i.test(filePath || "") ? "None" : "undefined";
    const retVal = retStmt.namedChild(0) ? normalizeAstNodeText(retStmt.namedChild(0)) : emptyRet;
    const catchHeader =
        typeof content === "string"
            ? content.slice(catchNode.startIndex, body.startIndex)
            : (catchNode.text || "").slice(0, Math.max(0, (body.startIndex ?? 0) - (catchNode.startIndex ?? 0)));
    const isNarrowPy =
        catchNode.type === "except_clause" &&
        !/\b(?:Exception|BaseException)\b/.test(catchHeader) &&
        /\bexcept\s+\w+/.test(catchHeader);
    if (!TRIVIAL_FALLBACK_VALS.has(retVal) || isNarrowPy || ERROR_NARROW_RE.test(bodyText)) return;
    if (/\/\*|\/\/|#/.test(bodyText)) return;
    if (
        tryBlock &&
        getExecutableStatements(tryBlock).length <= 5 &&
        SAFE_PROBE_TRY_RE.test(nodeSlice(tryBlock, content))
    )
        return;
    emit(
        findings,
        "fallback_masking",
        "slop_correctness",
        "medium",
        filePath,
        startLine,
        endLine,
        null,
        `This catch block returns \`${retVal}\` for every kind of error.`,
    );
}

function checkCatchClause(
    filePath,
    catchNode,
    touchedSet,
    findings,
    { content = null, zone = "production", fastGuard = false } = {},
) {
    const startLine = (catchNode.startPosition?.row ?? 0) + 1;
    const endLine = (catchNode.endPosition?.row ?? startLine - 1) + 1;
    if (touchedSet && !spanTouchesLines(startLine, endLine, touchedSet)) return;
    const body = findCatchBody(catchNode);
    if (!body) return;
    const stmts = getExecutableStatements(body);
    const tryBlock = catchNode.parent?.childForFieldName?.("body");
    const isTestOrBench = zone === "test" || TEST_OR_BENCH_CATCH_SKIP_RE.test(filePath || "");

    if (stmts.length === 0 || (stmts.length === 1 && stmts[0].type === "pass_statement")) {
        if (isTestOrBench || /\/\*|\/\/|#/.test(nodeSlice(catchNode, content))) return;
        if (!fastGuard && zone === "test" && tryBlock && CLEANUP_TRY_RE.test(nodeSlice(tryBlock, content))) return;
        return emit(
            findings,
            "empty_catch",
            "slop_correctness",
            "high",
            filePath,
            startLine,
            endLine,
            null,
            "This catch block is empty and does not say why.",
        );
    }
    if (stmts.length <= 2 && stmts.every(isLogStatement)) {
        return emit(
            findings,
            "log_and_swallow",
            "slop_correctness",
            "medium",
            filePath,
            startLine,
            endLine,
            null,
            "This catch block only logs the error. The caller does not learn that something failed.",
        );
    }
    if (
        stmts.length === 1 &&
        stmts[0].type === "return_statement" &&
        !isTestOrBench &&
        (fastGuard || zone === "production")
    ) {
        checkCatchFallbackReturn(filePath, catchNode, body, tryBlock, stmts[0], {
            content,
            startLine,
            endLine,
            findings,
        });
    }
}

function checkUnreachableInBlock(filePath, blockNode, touchedSet, findings) {
    const stmts = getExecutableStatements(blockNode);
    for (let i = 0; i < stmts.length - 1; i++) {
        if (!TERMINATOR_TYPES.has(stmts[i].type)) continue;
        const dead = stmts[i + 1];
        if (dead.type === "function_declaration" || dead.type === "generator_function_declaration") continue;
        const s = (dead.startPosition?.row ?? 0) + 1,
            e = (dead.endPosition?.row ?? s - 1) + 1;
        if (!touchedSet || spanTouchesLines(s, e, touchedSet)) {
            emit(
                findings,
                "unreachable_code",
                "slop_correctness",
                "high",
                filePath,
                s,
                e,
                null,
                `Unreachable statement after \`${stmts[i].type.replace("_statement", "")}\`.`,
            );
        }
        break;
    }
}

function checkIdenticalBranchesAndTautologies(filePath, node, touchedSet, findings) {
    const startLine = (node.startPosition?.row ?? 0) + 1;
    const endLine = (node.endPosition?.row ?? startLine - 1) + 1;
    if (touchedSet && !spanTouchesLines(startLine, endLine, touchedSet)) return;

    if (node.type === "if_statement") {
        const cond = node.childForFieldName?.("condition");
        const normCond = cond
            ? normalizeAstNodeText(cond)
                  .replace(/^\((.*)\)$/, "$1")
                  .trim()
            : "";
        if (normCond === "true" || normCond === "false" || normCond === "True" || normCond === "False") {
            emit(
                findings,
                "tautological_guard",
                "slop_correctness",
                "medium",
                filePath,
                startLine,
                startLine,
                null,
                `\`if (${normCond})\` always takes the same branch.`,
            );
        }
        const cons = node.childForFieldName?.("consequence");
        let alt = node.childForFieldName?.("alternative");
        if (alt?.type === "else_clause" && alt.namedChildCount === 1) alt = alt.namedChild(0);
        if (cons && alt && alt.type !== "if_statement") {
            const normA = normalizeAstNodeText(cons);
            if (normA.length >= 4 && normA === normalizeAstNodeText(alt)) {
                emit(
                    findings,
                    "identical_branches",
                    "slop_correctness",
                    "high",
                    filePath,
                    startLine,
                    endLine,
                    null,
                    "The `if` and `else` branches are the same.",
                );
            }
        }
        return;
    }
    if (node.type === "ternary_expression" || node.type === "conditional_expression") {
        const cons = node.childForFieldName?.("consequence"),
            alt = node.childForFieldName?.("alternative");
        const normA = cons ? normalizeAstNodeText(cons) : "";
        if (normA && alt && normA === normalizeAstNodeText(alt)) {
            emit(
                findings,
                "identical_branches",
                "slop_correctness",
                "high",
                filePath,
                startLine,
                endLine,
                null,
                `Both sides are the same: \`? ${normA.slice(0, 30)} : ${normA.slice(0, 30)}\`.`,
            );
        }
        return;
    }
    if (node.type === "binary_expression") {
        const left = node.childForFieldName?.("left"),
            right = node.childForFieldName?.("right");
        const op = node.childForFieldName?.("operator")?.text ?? "";
        if (left && right && /^(?:===|==|&&|\|\|)$/.test(op)) {
            const nl = normalizeAstNodeText(left);
            if (nl && nl === normalizeAstNodeText(right)) {
                emit(
                    findings,
                    "tautological_guard",
                    "slop_correctness",
                    "medium",
                    filePath,
                    startLine,
                    endLine,
                    null,
                    `Compares a value with itself: \`${nl.slice(0, 30)} ${op} ${nl.slice(0, 30)}\`.`,
                );
            }
        }
    }
}

const DEFAULT_OR_REST_TYPES = new Set([
    "assignment_pattern",
    "default_parameter",
    "optional_parameter",
    "rest_pattern",
    "list_splat_pattern",
    "dictionary_splat_pattern",
]);
const OPTS_PARAM_RE = /^(?:opts?|options|cfg|config|ctx|context)$/i;

function extractParamNames(fnNode) {
    const paramsNode = fnNode.childForFieldName?.("parameters") ?? fnNode.childForFieldName?.("parameter");
    if (!paramsNode) return { names: [], positionalCount: 0, hasDefaultsOrRest: false };
    if (paramsNode.type === "identifier")
        return { names: [paramsNode.text], positionalCount: 1, hasDefaultsOrRest: false };
    const names = [];
    let positionalCount = 0,
        hasDefaultsOrRest = false;
    const recordParam = (pat) => {
        if (!pat?.text) return;
        names.push(pat.text);
        if (pat.type !== "object_pattern" && pat.type !== "array_pattern" && !OPTS_PARAM_RE.test(pat.text))
            positionalCount += 1;
    };
    for (let i = 0, n = paramsNode.namedChildCount || 0; i < n; i++) {
        const p = paramsNode.namedChild(i);
        if (!p) continue;
        if (p.type === "object_pattern" || p.type === "array_pattern") {
            names.push(p.text);
            continue;
        }
        if (DEFAULT_OR_REST_TYPES.has(p.type)) {
            hasDefaultsOrRest = true;
            recordParam(p.childForFieldName?.("left") ?? p.childForFieldName?.("pattern") ?? p.namedChild(0));
        } else if (p.type === "required_parameter" || p.type === "typed_parameter") {
            recordParam(p.childForFieldName?.("pattern") ?? p.namedChild(0));
        } else if (p.type === "identifier") {
            if (p.text !== "self" && p.text !== "cls") recordParam(p);
        } else {
            names.push(p.text);
            positionalCount += 1;
        }
    }
    return { names, positionalCount, hasDefaultsOrRest };
}

function checkPassthroughWrapper(filePath, fnNode, fnName, paramsInfo, findings) {
    if (
        !fnName ||
        paramsInfo.hasDefaultsOrRest ||
        fnNode.type === "method_definition" ||
        fnNode.type === "method_declaration" ||
        fnNode.parent?.type === "pair" ||
        fnName === "constructor" ||
        fnName.startsWith("use")
    )
        return;
    const body = fnNode.childForFieldName?.("body");
    if (!body) return;
    let callExpr = body;
    if (BLOCK_TYPES.has(body.type)) {
        const stmts = getExecutableStatements(body);
        if (stmts.length !== 1 || (stmts[0].type !== "return_statement" && stmts[0].type !== "expression_statement"))
            return;
        callExpr = stmts[0].namedChild(0);
    }
    if (!callExpr || (callExpr.type !== "call_expression" && callExpr.type !== "call")) return;
    const argsNode = callExpr.childForFieldName?.("arguments");
    const argCount = argsNode?.namedChildCount || 0;
    if ((paramsInfo.names.length === 0 && argCount === 0) || argCount !== paramsInfo.names.length) return;
    for (let i = 0; i < argCount; i++) if ((argsNode.namedChild(i)?.text?.trim() ?? "") !== paramsInfo.names[i]) return;
    const callee = (callExpr.childForFieldName?.("function") ?? callExpr.namedChild(0))?.text?.trim() ?? "";
    if (!callee || callee === fnName || callee.includes("().") || callee.includes("?.") || callee.startsWith("this."))
        return;
    // A name for a pattern test, or a method that a base class asks for, is not a needless wrapper.
    if (callee.startsWith("/") || isInsideClass(fnNode)) return;
    const startLine = (fnNode.startPosition?.row ?? 0) + 1;
    emit(
        findings,
        "passthrough_wrapper",
        "slop_correctness",
        "low",
        filePath,
        startLine,
        (fnNode.endPosition?.row ?? startLine - 1) + 1,
        fnName,
        `\`${fnName}(${paramsInfo.names.join(", ")})\` only passes its arguments on to \`${callee}\`.`,
    );
}

const PLACEHOLDER_STUB_RE =
    /(?:throw\s+new\s+Error\s*\(\s*["'`][^"'`]*not\s+implemented|raise\s+NotImplementedError|\btodo!\s*\(|\bunimplemented!\s*\()/i;

function isInsideClass(node) {
    for (let cur = node.parent; cur; cur = cur.parent) if (cur.type === "class_definition") return true;
    return false;
}

function checkPlaceholderStub(filePath, fnNode, fnName, content, findings) {
    const body = fnNode.childForFieldName?.("body");
    if (!body || !PLACEHOLDER_STUB_RE.test(nodeSlice(body, content))) return;
    const stack = [body];
    while (stack.length > 0) {
        const n = stack.pop();
        if (!n || (n !== body && FN_TYPES.has(n.type))) continue;
        if (
            (n.type === "throw_statement" || n.type === "raise_statement" || n.type === "macro_invocation") &&
            PLACEHOLDER_STUB_RE.test(nodeSlice(n, content))
        ) {
            // A Python method that raises NotImplementedError is how a base class leaves it to its subclasses.
            if (
                n.type === "raise_statement" &&
                isInsideClass(fnNode) &&
                !/todo|not (?:yet )?implemented/i.test(nodeSlice(n, content))
            )
                return;
            const s = (fnNode.startPosition?.row ?? 0) + 1;
            return emit(
                findings,
                "placeholder_stub",
                "slop_correctness",
                "high",
                filePath,
                s,
                (fnNode.endPosition?.row ?? s - 1) + 1,
                fnName,
                `\`${fnName || "anonymous"}\` is not implemented.`,
            );
        }
        for (let i = (n.namedChildCount || 0) - 1; i >= 0; i--) stack.push(n.namedChild(i));
    }
}

const AI_SLOP_COMMENT_RE =
    /^\s*(?:\/\/|#|--)\s*(?:here we\b|helper function to\b|this function (?:is responsible for|handles|takes|returns)\b|let'?s\b|rest of the (?:code|implementation|file)\b|\.{3}\s*existing code\b|unchanged code\b)/i;
const COMMENT_STOPWORDS = new Set([
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "into",
    "then",
    "else",
    "when",
    "have",
    "will",
    "onto",
    "over",
    "under",
    "each",
    "all",
    "any",
    "not",
    "are",
    "was",
    "were",
    "can",
    "get",
    "set",
]);
const CODE_LIKE_COMMENT_RE =
    /^(?:(?:const|let|var|function|return|if|else|for|while|switch|try|catch|import|export|class|def|func|fn|pub|struct|impl)\b|[A-Za-z_$][\w$.]*\s*(?:=|\(|\+=|-=)|[{}[\]();]+$)/;

const extractNormWords = (str) =>
    new Set(
        (
            String(str || "")
                .replace(/([a-z])([A-Z])/g, "$1 $2")
                .toLowerCase()
                .match(/[a-z]{3,}/g) ?? []
        ).filter((w) => !COMMENT_STOPWORDS.has(w)),
    );

/** Whether line `i` belongs to the documentation of what follows, or is one line of a longer comment. */
function isDocComment(filePath, lines, i) {
    const isComment = (line) => /^\s*(?:\/\/|#|--)/.test(line ?? "");
    if (/^\s*\/\/[/!]/.test(lines[i]) || isComment(lines[i - 1]) || isComment(lines[i + 1])) return true;
    return filePath.endsWith(".go") && /^(?:func|type|var|const|package)\b/.test(lines[i + 1] ?? "");
}

function checkCommentsAndStubs(
    filePath,
    lines,
    touchedSet,
    findings,
    { root = null, wasm = null, precomputedCommentRanges = null, zone = "production" } = {},
) {
    let runStart = -1,
        runCount = 0;
    const astCommentLines =
        root || precomputedCommentRanges ? extractCommentOnlyLines(root, lines, precomputedCommentRanges) : null;
    const fallbackRe = astCommentLines ? null : singleLineCommentReForLang(filePath, wasm);
    const flushRun = (endLine) => {
        if (runCount >= 4 && (!touchedSet || spanTouchesLines(runStart, endLine, touchedSet))) {
            emit(
                findings,
                "commented_code",
                "slop_correctness",
                "low",
                filePath,
                runStart,
                endLine,
                null,
                `${runCount} lines of code that are commented out.`,
            );
        }
        runStart = -1;
        runCount = 0;
    };
    for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1,
            trimmed = lines[i].trim();
        const isComment = astCommentLines
            ? astCommentLines.has(lineNum) && /^(?:\/\/|#(?!!)|--)/.test(trimmed)
            : fallbackRe.test(trimmed);
        if (!isComment) {
            flushRun(lineNum - 1);
            continue;
        }
        const body = trimmed.replace(/^(?:\/\/|#|--)\s*/, "").trim();
        if (/^(?:plexer-ignore|eslint|@ts-|ts-|prettier|nolint|noqa|type:|pragma|[-=]{3,})/i.test(body)) {
            flushRun(lineNum - 1);
            continue;
        }
        if (CODE_LIKE_COMMENT_RE.test(body)) {
            if (runStart < 0) runStart = lineNum;
            runCount++;
        } else flushRun(lineNum - 1);
        if (touchedSet && !touchedSet.has(lineNum)) continue;
        if (AI_SLOP_COMMENT_RE.test(trimmed) && !isDocComment(filePath, lines, i)) {
            emit(
                findings,
                "ai_slop_comment",
                "slop_correctness",
                "low",
                filePath,
                lineNum,
                lineNum,
                null,
                `This comment describes the edit, not the code: "${body.slice(0, 60)}".`,
            );
            continue;
        }
        if (
            zone !== "production" ||
            isDocComment(filePath, lines, i) ||
            body.length < 12 ||
            CODE_LIKE_COMMENT_RE.test(body)
        )
            continue;
        const cWords = extractNormWords(body);
        if (cWords.size < 3 || cWords.size > 10) continue;
        const nextCode = [lines[i + 1] || "", lines[i + 2] || ""]
            .filter((l) => l.trim() && !/^(?:\/\/|#|--|\/\*|\*)/.test(l.trim()))
            .join(" ");
        if (!nextCode) continue;
        const codeWords = extractNormWords(nextCode);
        let hits = 0;
        for (const w of cWords) if (codeWords.has(w)) hits++;
        if (hits >= 3 && hits / cWords.size >= 0.75) {
            emit(
                findings,
                "restating_comment",
                "slop_correctness",
                "low",
                filePath,
                lineNum,
                lineNum,
                null,
                "This comment repeats the next line.",
            );
        }
    }
    flushRun(lines.length);
}

const DEBUG_CALL_RE = /^(?:console\.(?:log|debug|trace)|pdb\.set_trace|breakpoint|dbg!)$/;

function checkDebugLogNode(filePath, node, zone, touchedSet, findings) {
    const startLine = (node.startPosition?.row ?? 0) + 1;
    const endLine = (node.endPosition?.row ?? startLine - 1) + 1;
    if (touchedSet && !spanTouchesLines(startLine, endLine, touchedSet)) return;
    if (node.type === "debugger_statement") {
        return emit(
            findings,
            "debug_log",
            "slop_correctness",
            "high",
            filePath,
            startLine,
            endLine,
            "debugger",
            "`debugger` statement outside of tests.",
        );
    }
    if (zone === "test" || zone === "script" || isCliOutputPath(filePath)) return;
    if (node.type === "call_expression" || node.type === "call" || node.type === "macro_invocation") {
        const fnText =
            (
                node.childForFieldName?.("function") ??
                node.childForFieldName?.("macro") ??
                node.namedChild(0)
            )?.text?.trim() ?? "";
        if (DEBUG_CALL_RE.test(fnText) || (node.type === "macro_invocation" && fnText === "dbg")) {
            emit(
                findings,
                "debug_log",
                "slop_correctness",
                "medium",
                filePath,
                startLine,
                endLine,
                fnText,
                `Debug output \`${fnText}(...)\` outside of tests.`,
            );
        }
    }
}

function checkFileLevelAbstractions(filePath, root, lines, findings) {
    let reexports = 0,
        logicStmts = 0;
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const ch = root.namedChild(i);
        if (!ch || COMMENT_TYPES.has(ch.type) || ch.type === "import_statement") continue;
        if (ch.type === "export_statement") {
            const hasDecl = Boolean(ch.childForFieldName?.("declaration"));
            if (ch.childForFieldName?.("source") || (!hasDecl && /export\s*\{/.test(ch.text || ""))) {
                reexports++;
                continue;
            }
        }
        logicStmts++;
    }
    if (reexports >= 2 && logicStmts === 0 && !/(?:^|\/)index\.[a-z]+$/i.test(filePath)) {
        emit(
            findings,
            "reexport_barrel",
            "dead_code",
            "low",
            filePath,
            1,
            Math.max(1, lines.length),
            null,
            `This file only passes on ${reexports} exports and is no entry point of a package.`,
        );
    }
}

function analyzeFunctionSlop(normFile, node, content, findings, privateHelperDecls) {
    const nStart = node.startPosition.row + 1,
        nEnd = node.endPosition.row + 1;
    const fnName = getFnName(node);
    checkPlaceholderStub(normFile, node, fnName, content, findings);
    const paramsInfo = extractParamNames(node);
    checkPassthroughWrapper(normFile, node, fnName, paramsInfo, findings);
    const { complexity, maxNesting } = analyzeFunctionBodyMetrics(normFile, node, fnName, content, findings);
    if (complexity > 22) {
        emit(
            findings,
            "cognitive_complexity",
            "slop_correctness",
            complexity > 70 ? "high" : complexity > 40 ? "medium" : "low",
            normFile,
            nStart,
            nEnd,
            fnName,
            `\`${fnName || "anonymous"}\` is hard to follow: cognitive complexity ${complexity}, limit 22.`,
        );
    }
    if (maxNesting >= 6) {
        emit(
            findings,
            "deep_nesting",
            "slop_correctness",
            maxNesting >= 8 ? "high" : "medium",
            normFile,
            nStart,
            nEnd,
            fnName,
            `\`${fnName || "anonymous"}\` nests ${maxNesting} levels deep.`,
        );
    }
    const p = node.parent;
    const isExported =
        p?.type === "export_statement" ||
        p?.parent?.type === "export_statement" ||
        p?.parent?.parent?.type === "export_statement";
    const isTopLevel =
        p?.type === "program" ||
        p?.type === "module" ||
        (p?.type === "variable_declarator" && p?.parent?.parent?.type === "program");
    if (fnName && !isExported && isTopLevel) {
        privateHelperDecls.push({
            name: fnName,
            startLine: nStart,
            endLine: nEnd,
            loc: nEnd - nStart + 1,
            paramCount: paramsInfo.positionalCount,
        });
    }
}

function checkHelperShapes(normFile, privateHelperDecls, callNameCounts, findings) {
    const tiny = [];
    for (const h of privateHelperDecls) {
        const callers = callNameCounts.get(h.name) || 0;
        if (callers <= 1 && ((h.loc <= 20 && h.paramCount >= 7) || h.paramCount >= 10)) {
            emit(
                findings,
                "param_bloat",
                "slop_correctness",
                h.paramCount >= 11 ? "high" : h.paramCount >= 9 ? "medium" : "low",
                normFile,
                h.startLine,
                h.endLine,
                h.name,
                `\`${h.name}\` has one caller and takes ${h.paramCount} parameters: pass an object, or put it back into its caller.`,
            );
        }
        if (h.loc <= 5 && callers === 1) tiny.push(h);
    }
    if (tiny.length >= 4) {
        const preview = tiny
            .slice(0, 4)
            .map((h) => h.name)
            .join(", ");
        emit(
            findings,
            "over_fragmentation",
            "slop_correctness",
            tiny.length >= 8 ? "medium" : "low",
            normFile,
            tiny[0].startLine,
            tiny[tiny.length - 1].endLine,
            preview,
            `${tiny.length} helpers of at most 5 lines have one caller each (${preview}): put them back into their callers.`,
        );
    }
}

const CALL_TYPES = new Set(["call_expression", "call"]);
const IMPORT_TYPES = new Set(["import_statement", "import_from_statement"]);
const BRANCH_TYPES = new Set(["if_statement", "ternary_expression", "conditional_expression"]);

/** Runs the check that fits the type of the node, if there is one. */
function checkNodeByType(cursor, { normFile, content, zone, fastGuard }, touchedSet, findings) {
    const type = cursor.nodeType;
    const text = (maxLength = Infinity) =>
        content.slice(cursor.startIndex, Math.min(cursor.endIndex, cursor.startIndex + maxLength));
    if (CATCH_TYPES.has(type)) {
        checkCatchClause(normFile, cursor.currentNode, touchedSet, findings, { content, zone, fastGuard });
    } else if (BLOCK_TYPES.has(type) && BLOCK_TERM_QUICK_RE.test(text())) {
        checkUnreachableInBlock(normFile, cursor.currentNode, touchedSet, findings);
    } else if (
        type === "debugger_statement" ||
        ((CALL_TYPES.has(type) || type === "macro_invocation") && DEBUG_CALL_QUICK_RE.test(text(64)))
    ) {
        checkDebugLogNode(normFile, cursor.currentNode, zone, touchedSet, findings);
    } else if (
        !fastGuard &&
        zone === "production" &&
        (BRANCH_TYPES.has(type) || (type === "binary_expression" && BIN_TAUTOLOGY_QUICK_RE.test(text())))
    ) {
        checkIdenticalBranchesAndTautologies(normFile, cursor.currentNode, touchedSet, findings);
    }
}

/** Checks every node in one walk. The result is for the checks of the whole file, which `fastGuard` skips. */
function checkNodes(root, file, lines, touchedSet, findings) {
    const { normFile, content, zone, fastGuard } = file;
    const usedNames = fastGuard ? null : new Set();
    const commentRangesByLine = fastGuard ? null : new Map();
    const callNameCounts = new Map();
    const privateHelperDecls = [];
    const inspectFunctions = !fastGuard && zone === "production";
    const touchedBounds =
        fastGuard && touchedSet ? { min: Math.min(...touchedSet), max: Math.max(...touchedSet) } : null;
    let importDepth = 0;

    const onEnter = (cursor) => {
        if (!cursor.nodeIsNamed) return false;
        if (
            touchedBounds &&
            (cursor.endPosition.row + 1 < touchedBounds.min || cursor.startPosition.row + 1 > touchedBounds.max)
        )
            return true;
        const type = cursor.nodeType;
        if (!fastGuard) {
            if (IMPORT_TYPES.has(type)) importDepth++;
            else if (importDepth === 0) recordUsedName(cursor, type, content, usedNames);
            if (COMMENT_TYPES.has(type)) {
                recordCommentRange(cursor, lines, commentRangesByLine);
                return true;
            }
        }
        checkNodeByType(cursor, file, touchedSet, findings);
        if (!inspectFunctions) return false;
        if (CALL_TYPES.has(type)) {
            const head = content.slice(cursor.startIndex, Math.min(cursor.endIndex, cursor.startIndex + 64));
            const name = DIRECT_CALL_NAME_RE.exec(head)?.[1];
            if (name) callNameCounts.set(name, (callNameCounts.get(name) || 0) + 1);
        }
        if (
            FN_TYPES.has(type) &&
            spanTouchesLines(cursor.startPosition.row + 1, cursor.endPosition.row + 1, touchedSet)
        )
            analyzeFunctionSlop(normFile, cursor.currentNode, content, findings, privateHelperDecls);
        return false;
    };
    const onExit = (cursor) => {
        if (importDepth > 0 && cursor.nodeIsNamed && IMPORT_TYPES.has(cursor.nodeType)) importDepth--;
    };
    walkTreeCursor(root, onEnter, onExit);
    return { usedNames, commentRangesByLine, callNameCounts, privateHelperDecls };
}

export function checkFileAstSlop(filePath, content, opts = {}) {
    if (!filePath || typeof content !== "string" || content.length === 0) return [];
    const normFile = normPath(filePath);
    const zone = classifyZone(normFile);
    if (zone === "vendor" || zone === "generated") return [];

    const fastGuard = Boolean(opts.fastGuard);
    const touchedSet = normalizeTouchedLines(opts.touchedLines);
    const findings = [];
    const lines = content.split(/\r?\n/);
    const parsed = opts.root ? null : parseAstSync(normFile, content, opts.lang);
    const root = opts.root ?? parsed?.root ?? null;
    const wasm = resolveWasmName(normFile, opts.lang);
    try {
        if (!root) {
            if (!fastGuard) checkCommentsAndStubs(normFile, lines, touchedSet, findings, { root: null, wasm });
            return findings;
        }
        checkSyntaxErrors(normFile, root, touchedSet, findings, content);
        const walked = checkNodes(root, { normFile, content, zone, fastGuard }, lines, touchedSet, findings);
        checkImportsAndPhantomDeps(normFile, root, wasm, content, {
            touchedSet,
            fastGuard,
            repoRoot: opts.repoRoot ?? null,
            declaredDeps: opts.declaredDeps ?? null,
            skipPhantomDeps: Boolean(opts.skipPhantomDeps),
            precomputedUsedNames: walked.usedNames,
            findings,
        });
        if (!fastGuard) {
            if (zone === "production")
                checkHelperShapes(normFile, walked.privateHelperDecls, walked.callNameCounts, findings);
            checkCommentsAndStubs(normFile, lines, touchedSet, findings, {
                root,
                wasm,
                precomputedCommentRanges: walked.commentRangesByLine,
                zone,
            });
            if (!touchedSet && zone === "production") checkFileLevelAbstractions(normFile, root, lines, findings);
        } else if (opts.db && !opts.skipReinvention) {
            const rawReinventions = findFastHelperReinvention(normFile, root, {
                store: opts.db,
                read: opts.repoRoot ? fileReader(opts.repoRoot) : null,
                repoRoot: opts.repoRoot ?? null,
                touchedLines: touchedSet,
                threshold: 0.9,
            });
            findings.push(...filterHelperReinventionFindings(normFile, rawReinventions, opts.repoRoot ?? null));
        }
        return findings;
    } finally {
        parsed?.root._tree?.delete?.();
    }
}
