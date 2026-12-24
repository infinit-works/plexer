/**
 * Shared AST definition scoping, enclosing container lookup, and leading doc-comment extraction.
 */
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

const PREPROC_DIRECTIVE_RE = /^#\s*(?:include|define|ifdef|ifndef|if|elif|else|endif|undef|pragma|region|endregion|line|error|warning)\b/;
const C_PREPROC_LANGS = new Set(["c", "cpp", "c_sharp", "objc"]);
const IGNORE_COMMENT_RE = /^(@\w+|eslint-|prettier-|ts-|nolint|noinspection|luacheck:|selene:|!strict|!nocheck|!native|!optimize|TODO\b|FIXME\b)/i;
const PY_DOCSTRING_RE = /^[ \t]*(?:async\s+)?(?:def|class)\s+[^\n]+:\s*\n[ \t]*r?(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/;
const ENCLOSING_DEF_INDEX = new WeakMap();
const DEF_CONTAINER = /(definition|declaration|specifier|declarator|_item)$/;
const TYPE_CONTAINER = /^(struct|enum|union|opaque|class|interface|trait|module)_(declaration|definition)$/;

const OCAML_BINDING_NODES = new Set(["let_binding", "module_binding", "class_binding", "class_type_binding", "type_binding"]);

function skipPrecedingDecorators(lines, startRow) {
    let r = startRow - 1;
    let skipped = 0;
    while (r >= 0 && skipped < 16) {
        const trimmed = lines[r].trim();
        if (/^(@[A-Za-z_]|#\[)/.test(trimmed)) { r--; skipped++; continue; }
        // Handle closing lines of multiline decorators like `@route(\n  "/x",\n)` or `#[cfg(\n  test\n)]`.
        if ((trimmed.endsWith(")") || trimmed.endsWith(")]")) && skipped < 16) {
            let depth = 0, found = false, j = r;
            for (; j >= 0 && r - j < 12; j--) {
                const s = lines[j];
                for (let k = s.length - 1; k >= 0; k--) {
                    if (s[k] === ")") depth++;
                    else if (s[k] === "(") depth--;
                }
                const jt = s.trim();
                if (depth <= 0 && /^(@[A-Za-z_]|#\[)/.test(jt)) { found = true; break; }
            }
            if (found) { skipped += r - j + 1; r = j - 1; continue; }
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
        : (last.endsWith("]]") || last.endsWith("]=]")) ? (l) => /^--\[=*\[/.test(l) : null;
    const out = [];
    if (isOpen) {
        let sawStart = false;
        while (r >= 0) {
            const line = lines[r--].trim();
            out.unshift(line);
            if (isOpen(line)) { sawStart = true; break; }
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

function buildEnclosingSegments(defs) {
    const points = new Set();
    const starts = new Map();
    const ends = new Map();
    for (let i = 0; i < defs.length; i++) {
        const d = defs[i];
        if (d.startIndex >= d.endIndex) continue;
        points.add(d.startIndex);
        points.add(d.endIndex);
        const item = { def: d, span: d.endIndex - d.startIndex, idx: i };
        let s = starts.get(d.startIndex);
        if (!s) starts.set(d.startIndex, (s = []));
        s.push(item);
        let e = ends.get(d.endIndex);
        if (!e) ends.set(d.endIndex, (e = []));
        e.push(item);
    }
    const coords = [...points].sort((a, b) => a - b);
    if (coords.length < 2) return [];
    const active = new Set();
    const segments = [];
    for (let i = 0; i < coords.length - 1; i++) {
        const pos = coords[i];
        for (const item of ends.get(pos) ?? []) active.delete(item);
        for (const item of starts.get(pos) ?? []) active.add(item);
        let best = null;
        for (const item of active) {
            if (!best || item.span < best.span || (item.span === best.span && item.idx < best.idx)) best = item;
        }
        if (!best) continue;
        const nextPos = coords[i + 1];
        const prev = segments[segments.length - 1];
        if (prev && prev.end === pos && prev.def === best.def) prev.end = nextPos;
        else segments.push({ start: pos, end: nextPos, def: best.def });
    }
    return segments;
}

export function enclosingDef(defs, at) {
    if (!defs?.length) return undefined;
    if (defs.length <= 16) {
        let best;
        let bestSpan = Infinity;
        for (const d of defs) {
            if (d.startIndex <= at && at < d.endIndex) {
                const span = d.endIndex - d.startIndex;
                if (span < bestSpan) { bestSpan = span; best = d; }
            }
        }
        return best;
    }
    let cached = ENCLOSING_DEF_INDEX.get(defs);
    if (!cached || cached.length !== defs.length) {
        cached = { length: defs.length, segments: buildEnclosingSegments(defs) };
        ENCLOSING_DEF_INDEX.set(defs, cached);
    }
    const segs = cached.segments;
    for (let lo = 0, hi = segs.length - 1; lo <= hi;) {
        const mid = (lo + hi) >>> 1;
        const seg = segs[mid];
        if (at < seg.start) hi = mid - 1;
        else if (at >= seg.end) lo = mid + 1;
        else return seg.def;
    }
    return undefined;
}

export function defScope(node, langName) {
    let n = node;
    const isOcaml = langName === "ocaml" || langName === "ocaml_interface";
    while (n.parent && DEF_CONTAINER.test(n.parent.type) && !TYPE_CONTAINER.test(n.parent.type)) {
        if (isOcaml && OCAML_BINDING_NODES.has(n.type)) break;
        n = n.parent;
    }
    if (langName !== "dart") return n;
    let body = "nextNamedSibling" in n ? (n.nextNamedSibling ?? null) : null;
    if (!body && n.parent?.namedChild) {
        const count = n.parent.namedChildCount ?? 0;
        for (let i = 0; i < count - 1; i++) {
            const c = n.parent.namedChild(i);
            if (c && c.startIndex === n.startIndex && c.endIndex === n.endIndex) {
                body = n.parent.namedChild(i + 1);
                break;
            }
        }
    }
    if (body?.type !== "function_body") return n;
    return {
        type: n.type,
        text: n.text,
        startIndex: n.startIndex,
        endIndex: body.endIndex,
        startPosition: n.startPosition,
        endPosition: body.endPosition,
        parent: n.parent,
        get childCount() { return n.childCount ?? 0; },
        get namedChildCount() { return n.namedChildCount ?? 0; },
        get namedChildren() { return n.namedChildren ?? []; },
        get nextNamedSibling() { return body.nextNamedSibling ?? null; },
        child: (i) => n.child?.(i) ?? null,
        namedChild: (i) => n.namedChild?.(i) ?? null,
        childForFieldName: (f) => n.childForFieldName?.(f) ?? null,
        childrenForFieldName: (f) => n.childrenForFieldName?.(f) ?? [],
    };
}
