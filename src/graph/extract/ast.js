/**
 * Shared AST definition scoping, enclosing container lookup, and leading doc-comment extraction.
 */
import { contentHash } from "../../util/id.js";

export const fileNode = (path, source, hash = contentHash(source)) => ({
    id: path,
    name: path.split("/").pop(),
    kind: "file",
    path,
    span: `L1-L${source.split("\n").length}`,
    signature: null,
    exported: true,
    body_hash: hash,
    chars: source.length,
    summary: null,
});

export const KIND = {
    function: "function",
    method: "method",
    class: "class",
    interface: "interface",
    type: "type",
    struct: "struct",
    enum: "enum",
    module: "module",
    constant: "constant",
    variable: "variable",
    field: "variable",
    object: "class",
    property: "variable",
};

const PREPROC_DIRECTIVE_RE =
    /^#\s*(?:include|define|ifdef|ifndef|if|elif|else|endif|undef|pragma|region|endregion|line|error|warning)\b/;
const C_PREPROC_LANGS = new Set(["c", "cpp", "c_sharp", "objc"]);
const IGNORE_COMMENT_RE =
    /^(@\w+|eslint-|prettier-|ts-|nolint|noinspection|luacheck:|selene:|!strict|!nocheck|!native|!optimize|TODO\b|FIXME\b)/i;
const PY_DOCSTRING_RE = /^[ \t]*(?:async\s+)?(?:def|class)\s+[^\n]+:\s*\n[ \t]*r?(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/;
const DEF_CONTAINER = /(definition|declaration|specifier|declarator|_item)$/;
const TYPE_CONTAINER = /^(struct|enum|union|opaque|class|interface|trait|module)_(declaration|definition)$/;

const OCAML_BINDING_NODES = new Set([
    "let_binding",
    "module_binding",
    "class_binding",
    "class_type_binding",
    "type_binding",
]);

function skipPrecedingDecorators(lines, startRow) {
    let r = startRow - 1;
    let skipped = 0;
    while (r >= 0 && skipped < 16) {
        const trimmed = lines[r].trim();
        if (/^(@[A-Za-z_]|#\[)/.test(trimmed)) {
            r--;
            skipped++;
            continue;
        }
        // Handle closing lines of multiline decorators like `@route(\n  "/x",\n)` or `#[cfg(\n  test\n)]`.
        if ((trimmed.endsWith(")") || trimmed.endsWith(")]")) && skipped < 16) {
            let depth = 0,
                found = false,
                j = r;
            for (; j >= 0 && r - j < 12; j--) {
                const s = lines[j];
                for (let k = s.length - 1; k >= 0; k--) {
                    if (s[k] === ")") depth++;
                    else if (s[k] === "(") depth--;
                }
                const jt = s.trim();
                if (depth <= 0 && /^(@[A-Za-z_]|#\[)/.test(jt)) {
                    found = true;
                    break;
                }
            }
            if (found) {
                skipped += r - j + 1;
                r = j - 1;
                continue;
            }
        }
        break;
    }
    return r;
}

function collectPrecedingCommentLines(lines, startRow, lang = "") {
    let r = skipPrecedingDecorators(lines, startRow);
    if (r < 0) return [];
    const last = lines[r].trim();
    const isOpen = last.endsWith("*/")
        ? (l) => l.includes("/*")
        : last.endsWith("]]") || last.endsWith("]=]")
          ? (l) => /^--\[=*\[/.test(l)
          : null;
    const out = [];
    if (isOpen) {
        let sawStart = false;
        while (r >= 0) {
            const line = lines[r--].trim();
            out.unshift(line);
            if (isOpen(line)) {
                sawStart = true;
                break;
            }
            if (out.length > 30) break;
        }
        // Only treat as a block doc comment if the opening line starts with the comment delimiter
        // (avoiding inline code like `const x = 1; /* note */`) and ends cleanly at the closing delimiter.
        if (!sawStart) return [];
        if (last.endsWith("*/") && !out[0].startsWith("/*")) return [];
        if ((last.endsWith("]]") || last.endsWith("]=]")) && !/^--\[=*\[/.test(out[0])) return [];
        return out;
    }
    const isPreproc = C_PREPROC_LANGS.has(lang);
    while (r >= 0 && out.length < 25) {
        const line = lines[r].trim();
        if ((isPreproc && PREPROC_DIRECTIVE_RE.test(line)) || !/^(\/\/|---?|\*\s|#(?!!|\[))/.test(line)) break;
        out.unshift(line);
        r--;
    }
    return out;
}

export function extractLeadingSummary(lines, startRow, bodyText = "", lang = "") {
    if (Array.isArray(lines) && startRow > 0) {
        const parts = [];
        for (const raw of collectPrecedingCommentLines(lines, startRow, lang)) {
            const cleaned = raw
                .replace(/^(\/\*\*+|\/\*+|\*+\/|\*+|\/{2,3}!|--+\[=*\[|\]=*\]|--+|#+'?)\s*/, "")
                .replace(/\*+\/\s*$/, "")
                .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
                .replace(/<[^>]+>/g, "")
                .trim();
            if (!cleaned || IGNORE_COMMENT_RE.test(cleaned) || /^[-=*_~]{3,}$/.test(cleaned)) {
                if (parts.length > 0) break;
                continue;
            }
            parts.push(cleaned);
            if (parts.join(" ").length >= 220) break;
        }
        if (parts.length > 0) {
            const joined = parts.join(" ");
            return joined.length > 220 ? `${joined.slice(0, 217)}...` : joined;
        }
    }
    if (!bodyText) return null;
    const pyMatch = bodyText.match(PY_DOCSTRING_RE);
    const doc = pyMatch?.[1] ?? pyMatch?.[2];
    if (!doc) return null;
    for (const raw of doc.split("\n")) {
        const cleaned = raw.trim();
        if (cleaned) return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
    }
    return null;
}

/** The smallest definition around a position. */
export function enclosingDef(defs, at) {
    let best;
    for (const def of defs)
        if (
            def.startIndex <= at &&
            at < def.endIndex &&
            !(best?.endIndex - best?.startIndex <= def.endIndex - def.startIndex)
        )
            best = def;
    return best;
}

export function defScope(node, langName) {
    let n = node;
    const isOcaml = langName === "ocaml" || langName === "ocaml_interface";
    while (n.parent && DEF_CONTAINER.test(n.parent.type) && !TYPE_CONTAINER.test(n.parent.type)) {
        if (isOcaml && OCAML_BINDING_NODES.has(n.type)) break;
        n = n.parent;
    }
    const body = langName === "dart" ? n.nextNamedSibling : null;
    if (body?.type !== "function_body") return n;
    return {
        startIndex: n.startIndex,
        endIndex: body.endIndex,
        startPosition: n.startPosition,
        endPosition: body.endPosition,
        parent: n.parent,
    };
}
