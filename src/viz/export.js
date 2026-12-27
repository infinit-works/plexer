/**
 * `plexer viz --export <dir>`: self-contained single-file HTML viewer export.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadGraphCached } from "../context/graph-store.js";
import { augmentGraphWithRepoFiles, encodeCompactCodeGraph, renderHealthTreemapData } from "./serve.js";
import { buildHealthSummaryFromSqlite as buildVizHealthPayload } from "../health/index.js";
import { VIEWER_ESM_ORDER } from "./viewer-assets.js";

const DEFAULT_VIEWER_DIR = fileURLToPath(new URL("../viewer/", import.meta.url));
const LINK_TAG = '<link rel="stylesheet" href="/style.css">';
const VIEWPORT_META_TAG = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const EXPORT_CSP_META =
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;\">";
const REGEX_PRECEDING_KEYWORDS = new Set([
    "return",
    "case",
    "throw",
    "typeof",
    "in",
    "of",
    "void",
    "delete",
    "new",
    "yield",
    "await",
    "else",
    "do",
    "export",
    "default",
]);
const REGEX_PRECEDING_CHARS = new Set([
    "",
    "(",
    "[",
    "{",
    ":",
    ";",
    ",",
    "=",
    "!",
    "?",
    "&",
    "|",
    "^",
    "~",
    "+",
    "*",
    "%",
    "<",
    ">",
    "-",
    "/",
]);
const EXPORT_DECL_KEYWORDS = new Set(["function", "const", "let", "var", "class"]);

const WS_RE = /\s+/y;
const COMMENT_RE = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y;
const IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const STRING_RE = /'(?:\\[\s\S]|[^'\\\r\n])*'?|"(?:\\[\s\S]|[^"\\\r\n])*"?/y;
const REGEX_RE = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\\r\n[])+\/[a-zA-Z]*/y;

const inlineJson = (value) =>
    JSON.stringify(value ?? null)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");

function matchSticky(re, src, idx) {
    re.lastIndex = idx;
    const m = re.exec(src);
    return m ? { text: m[0], end: re.lastIndex } : null;
}

function skipWsAndComments(src, idx) {
    let i = idx;
    while (i < src.length) {
        const ws = matchSticky(WS_RE, src, i);
        if (ws) {
            i = ws.end;
            continue;
        }
        const cm = matchSticky(COMMENT_RE, src, i);
        if (cm) {
            i = cm.end;
            continue;
        }
        break;
    }
    return i;
}

function readTemplateLiteralEnd(src, start) {
    let i = start + 1;
    while (i < src.length) {
        const ch = src[i];
        if (ch === "\\") {
            i += 2;
            continue;
        }
        if (ch === "`") return i + 1;
        if (ch === "$" && src[i + 1] === "{") {
            i = scanBraceGroupEnd(src, i + 1);
            continue;
        }
        i++;
    }
    return src.length;
}

function advanceNonCodeToken(src, i, prevSig, prevWord) {
    const ws = matchSticky(WS_RE, src, i) || matchSticky(COMMENT_RE, src, i);
    if (ws) return { end: ws.end, sig: prevSig, word: prevWord };
    const ch = src[i];
    if (ch === '"' || ch === "'") {
        const m = matchSticky(STRING_RE, src, i);
        return { end: m ? m.end : i + 1, sig: "str", word: "" };
    }
    if (ch === "`") return { end: readTemplateLiteralEnd(src, i), sig: "tpl", word: "" };
    const regexAllowed =
        prevSig === "ident" ? REGEX_PRECEDING_KEYWORDS.has(prevWord) : REGEX_PRECEDING_CHARS.has(prevSig);
    if (ch === "/" && regexAllowed) {
        const m = matchSticky(REGEX_RE, src, i);
        if (m) return { end: m.end, sig: "regex", word: "" };
    }
    return null;
}

function scanBraceGroupEnd(src, openBraceIdx) {
    let i = openBraceIdx + 1,
        depth = 1,
        prevSig = "{",
        prevWord = "";
    while (i < src.length && depth > 0) {
        const nonCode = advanceNonCodeToken(src, i, prevSig, prevWord);
        if (nonCode) {
            ({ end: i, sig: prevSig, word: prevWord } = nonCode);
            continue;
        }
        const ch = src[i];
        if (ch === "{") depth++;
        else if (ch === "}" && --depth === 0) return i + 1;
        const ident = matchSticky(IDENT_RE, src, i);
        if (ident) {
            prevSig = "ident";
            prevWord = ident.text;
            i = ident.end;
            continue;
        }
        prevSig = ch;
        prevWord = "";
        i++;
    }
    return src.length;
}

function matchLocalFromSpecifier(src, fromEndIdx) {
    const specPos = skipWsAndComments(src, fromEndIdx);
    const str = matchSticky(STRING_RE, src, specPos);
    if (!str) return null;
    const spec = str.text.slice(1, -1);
    if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
    let idx = str.end;
    const attr = matchSticky(IDENT_RE, src, skipWsAndComments(src, idx));
    if (attr && (attr.text === "with" || attr.text === "assert")) {
        const braceIdx = skipWsAndComments(src, attr.end);
        if (src[braceIdx] === "{") idx = scanBraceGroupEnd(src, braceIdx);
    }
    const semiIdx = skipWsAndComments(src, idx);
    return { end: src[semiIdx] === ";" ? semiIdx + 1 : idx, replacement: "" };
}

function matchStaticImport(src, kwEnd) {
    const afterKw = skipWsAndComments(src, kwEnd);
    const ch = src[afterKw];
    if (!ch || ch === "(" || ch === ".") return null;
    if (ch === '"' || ch === "'") return matchLocalFromSpecifier(src, kwEnd);
    let i = afterKw;
    while (i < src.length) {
        i = skipWsAndComments(src, i);
        if (i >= src.length || src[i] === ";") return null;
        if (src[i] === "{") {
            i = scanBraceGroupEnd(src, i);
            continue;
        }
        if (src[i] === '"' || src[i] === "'") {
            i = matchSticky(STRING_RE, src, i)?.end ?? i + 1;
            continue;
        }
        const ident = matchSticky(IDENT_RE, src, i);
        if (!ident) {
            i++;
            continue;
        }
        if (ident.text === "from") return matchLocalFromSpecifier(src, ident.end);
        i = ident.end;
    }
    return null;
}

function isNamedDefaultDecl(src, afterDefault) {
    const first = matchSticky(IDENT_RE, src, afterDefault);
    if (!first) return false;
    let kwEnd = first.end,
        kind = first.text;
    if (kind === "async") {
        const next = matchSticky(IDENT_RE, src, skipWsAndComments(src, kwEnd));
        if (next?.text !== "function") return false;
        kind = "function";
        kwEnd = next.end;
    }
    if (kind === "function") {
        let p = skipWsAndComments(src, kwEnd);
        if (src[p] === "*") p = skipWsAndComments(src, p + 1);
        return Boolean(matchSticky(IDENT_RE, src, p));
    }
    if (kind === "class") {
        const name = matchSticky(IDENT_RE, src, skipWsAndComments(src, kwEnd));
        return Boolean(name && name.text !== "extends");
    }
    return false;
}

const SCRIPT_TAG = '<script type="module" src="/app.js"></script>';

function emitExportAliasBindings(specText, bindingState) {
    const cleaned = specText.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
    const lines = [];
    for (const part of cleaned.split(",")) {
        const item = part.trim();
        if (!item) continue;
        const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(item);
        if (!m) continue;
        const [, local, exported] = m;
        if (exported === "default") {
            lines.push(`const __plexerDefault_${bindingState.moduleIndex}_${bindingState.counter++} = ${local};`);
        } else if (exported !== local) {
            lines.push(`const ${exported} = ${local};`);
        }
    }
    return lines.join(" ");
}

function dedupeTreemapIssuesForExport(treemapData, health) {
    const byFile = health?.by_file;
    if (!treemapData?.tree || !byFile) return treemapData;
    const stripNode = (node) => {
        if (!node || typeof node !== "object") return node;
        if (node.kind === "file") {
            if (
                Array.isArray(node.issues) &&
                node.issues.length > 0 &&
                node.path &&
                Object.hasOwn(byFile, node.path) &&
                Array.isArray(byFile[node.path]?.issues)
            ) {
                const { issues: _dup, ...rest } = node;
                return { ...rest, issuesRef: 1 };
            }
            return node;
        }
        return Array.isArray(node.children) ? { ...node, children: node.children.map(stripNode) } : node;
    };
    return { ...treemapData, tree: stripNode(treemapData.tree) };
}

function matchStaticExport(src, kwEnd, bindingState) {
    const afterKw = skipWsAndComments(src, kwEnd);
    const ch = src[afterKw];
    if (!ch) return null;
    if (ch === "*") {
        let p = skipWsAndComments(src, afterKw + 1);
        const maybeAs = matchSticky(IDENT_RE, src, p);
        if (maybeAs?.text === "as") {
            const alias = matchSticky(IDENT_RE, src, skipWsAndComments(src, maybeAs.end));
            if (!alias) return null;
            p = skipWsAndComments(src, alias.end);
        }
        const from = matchSticky(IDENT_RE, src, p);
        return from?.text === "from" ? matchLocalFromSpecifier(src, from.end) : null;
    }
    if (ch === "{") {
        const afterBraces = scanBraceGroupEnd(src, afterKw);
        const from = matchSticky(IDENT_RE, src, skipWsAndComments(src, afterBraces));
        if (from?.text === "from") return matchLocalFromSpecifier(src, from.end);
        const semiPos = skipWsAndComments(src, afterBraces);
        const aliasBindings = emitExportAliasBindings(
            src.slice(afterKw + 1, Math.max(afterKw + 1, afterBraces - 1)),
            bindingState,
        );
        return { end: src[semiPos] === ";" ? semiPos + 1 : afterBraces, replacement: aliasBindings };
    }
    const next = matchSticky(IDENT_RE, src, afterKw);
    if (!next) return null;
    if (next.text === "default") {
        const afterDefault = skipWsAndComments(src, next.end);
        if (isNamedDefaultDecl(src, afterDefault)) return { end: afterDefault, replacement: "" };
        return {
            end: afterDefault,
            replacement: `const __plexerDefault_${bindingState.moduleIndex}_${bindingState.counter++} = `,
        };
    }
    if (next.text === "async") {
        const fn = matchSticky(IDENT_RE, src, skipWsAndComments(src, next.end));
        return fn?.text === "function" ? { end: afterKw, replacement: "" } : null;
    }
    return EXPORT_DECL_KEYWORDS.has(next.text) ? { end: afterKw, replacement: "" } : null;
}

/**
 * Strip top-level ESM `import`/`export` directives without corrupting literals, regexes, or comments.
 */
export function stripModuleDirectives(src, moduleIndex = 0) {
    let out = "",
        lastEmit = 0,
        i = 0,
        depth = 0,
        prevSig = "",
        prevWord = "";
    const bindingState = { moduleIndex, counter: 0 };

    while (i < src.length) {
        const nonCode = advanceNonCodeToken(src, i, prevSig, prevWord);
        if (nonCode) {
            ({ end: i, sig: prevSig, word: prevWord } = nonCode);
            continue;
        }
        const ch = src[i];
        if (ch === "{" || ch === "(" || ch === "[") {
            depth++;
            prevSig = ch;
            prevWord = "";
            i++;
            continue;
        }
        if (ch === "}" || ch === ")" || ch === "]") {
            if (depth > 0) depth--;
            prevSig = ch;
            prevWord = "";
            i++;
            continue;
        }
        const ident = matchSticky(IDENT_RE, src, i);
        if (!ident) {
            prevSig = ch;
            prevWord = "";
            i++;
            continue;
        }
        const matched =
            depth === 0 && prevSig !== "."
                ? ident.text === "import"
                    ? matchStaticImport(src, ident.end)
                    : ident.text === "export"
                      ? matchStaticExport(src, ident.end, bindingState)
                      : null
                : null;
        if (matched) {
            out += src.slice(lastEmit, i) + matched.replacement;
            lastEmit = i = matched.end;
            prevSig = matched.replacement ? "=" : ";";
            prevWord = "";
            continue;
        }
        prevSig = "ident";
        prevWord = ident.text;
        i = ident.end;
    }
    return out + src.slice(lastEmit);
}

function buildInlineViewerBundle(viewerDir) {
    const parts = [];
    for (let idx = 0; idx < VIEWER_ESM_ORDER.length; idx++) {
        const file = VIEWER_ESM_ORDER[idx];
        const full = join(viewerDir, file);
        if (existsSync(full))
            parts.push(`// --- ${file} ---\n${stripModuleDirectives(readFileSync(full, "utf8"), idx)}`);
    }
    const bundleJs = parts.join("\n\n");
    new vm.Script(bundleJs, { filename: "plexer-viewer-bundle.js" });
    return bundleJs;
}

function minifyCssForExport(css) {
    let out = "",
        i = 0;
    while (i < css.length) {
        const ch = css[i];
        if (ch === '"' || ch === "'") {
            let j = i + 1;
            while (j < css.length && css[j] !== ch) j += css[j] === "\\" ? 2 : 1;
            out += css.slice(i, Math.min(css.length, j + 1));
            i = j + 1;
            continue;
        }
        if (ch === "/" && css[i + 1] === "*") {
            const end = css.indexOf("*/", i + 2);
            i = end === -1 ? css.length : end + 2;
            continue;
        }
        let j = i;
        while (j < css.length && css[j] !== '"' && css[j] !== "'" && !(css[j] === "/" && css[j + 1] === "*")) j++;
        out += css
            .slice(i, j)
            .replace(/\s+/g, " ")
            .replace(/\s*([{};,])\s*/g, "$1")
            .replace(/;}/g, "}");
        i = j;
    }
    return out.trim();
}

export function exportViz(opts) {
    const viewerDir = opts?.viewerDir || DEFAULT_VIEWER_DIR;
    const html = readFileSync(join(viewerDir, "index.html"), "utf8");
    if (!html.includes(LINK_TAG) || !html.includes(SCRIPT_TAG)) {
        throw new Error("viz export: viewer/index.html no longer matches the asset tags this exporter rewrites");
    }
    const css = minifyCssForExport(readFileSync(join(viewerDir, "style.css"), "utf8"));
    const bundleJs = buildInlineViewerBundle(viewerDir);
    const tabs = [
        ...new Set((opts.tabs ?? ["context", "code", "outline"]).map((t) => (t === "modules" ? "files" : t))),
    ];
    const wantContext = Boolean(opts.contextGraph) || tabs.includes("context");
    const context = opts.contextGraph ?? { nodes: [], edges: [], meta: {} };
    const wantedCode = tabs.some((t) => t === "code" || t === "files" || t === "symbols" || t === "outline");
    const repoRoot = opts.rootDir ?? dirname(opts.contextDir);
    const loadedCode = wantedCode ? loadGraphCached(opts.contextDir) : null;
    const rawCode = loadedCode ? augmentGraphWithRepoFiles(loadedCode, repoRoot, opts.contextDir) : null;
    const codeNodes = rawCode?.nodes?.length ?? 0;
    const health = buildVizHealthPayload(opts.contextDir);
    const treemapData =
        !opts.tabs || tabs.includes("treemap") ? renderHealthTreemapData(repoRoot, opts.contextDir) : null;
    const effectiveTabs =
        treemapData && !tabs.includes("treemap")
            ? [...tabs, "treemap"]
            : tabs.filter((t) => t !== "treemap" || Boolean(treemapData));
    let defaultTab = tabs.includes("files") && !tabs.includes("code") ? "files" : "code";
    if (wantContext && (opts.contextGraph || context.nodes.length > 0 || (codeNodes === 0 && !treemapData)))
        defaultTab = "context";
    else if (codeNodes === 0 && treemapData && effectiveTabs.includes("treemap")) defaultTab = "treemap";

    const contextGraph = {
        ...context,
        meta: { ...context.meta, repoName: opts.repoName, subtitle: opts.subtitle, defaultTab, tabs: effectiveTabs },
    };
    const compactTreemap = dedupeTreemapIssuesForExport(treemapData, health);
    const data = `<script>window.__PLEXER_DATA__ = {\n  health: ${inlineJson(health)},\n  treemapData: ${inlineJson(compactTreemap)},\n  contextGraph: ${inlineJson(contextGraph)},\n  codeGraph: ${inlineJson(rawCode ? encodeCompactCodeGraph(rawCode) : null)}\n};</script>`;
    const htmlWithCsp = /http-equiv\s*=\s*["']content-security-policy["']/i.test(html)
        ? html
        : html.replace(VIEWPORT_META_TAG, `${VIEWPORT_META_TAG}\n  ${EXPORT_CSP_META}`);
    const page = htmlWithCsp
        .replace(LINK_TAG, () => `<style>\n${css.replace(/<\/style/gi, "<\\/style")}\n</style>`)
        .replace(
            SCRIPT_TAG,
            () => `${data}\n<script type="module">\n${bundleJs.replace(/<\/script/gi, "<\\/script")}\n</script>`,
        );
    mkdirSync(opts.outDir, { recursive: true });
    const file = join(opts.outDir, "index.html");
    writeFileSync(file, page);
    return {
        file,
        bytes: Buffer.byteLength(page),
        contextNodes: contextGraph.nodes.length,
        codeNodes,
        hasTreemap: Boolean(treemapData),
        defaultTab,
        tabs: effectiveTabs,
    };
}
