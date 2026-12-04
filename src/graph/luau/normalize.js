/**
 * Luau 2024-2026 syntax normalization and WASM tree-sitter parsing.
 * Preserves exact 1-based line numbers across all source rewrites.
 */

import { parseTreeWithTimeout } from "../parse-timeout.js";

const PARSE_CHUNK = 16384;
const LUAU_PARSERS = new WeakMap();

export const LUAU_STDLIB_TABLES = new Set([
    "table", "string", "math", "bit32", "buffer", "task", "coroutine", "utf8", "os", "debug",
    "Instance", "Vector2", "Vector3", "Vector2int16", "Vector3int16", "CFrame", "Color3", "BrickColor",
    "UDim", "UDim2", "Rect", "Region3", "Region3int16", "Ray", "NumberRange", "NumberSequence",
    "NumberSequenceKeypoint", "ColorSequence", "ColorSequenceKeypoint", "PhysicalProperties",
    "OverlapParams", "RaycastParams", "TweenInfo", "DateTime", "Random", "Axes", "Faces",
    "Font", "SharedTable", "CatalogSearchParams", "DockWidgetPluginGuiInfo", "PathWaypoint",
    "Enum", "game", "workspace", "script", "plugin",
]);

export const LUAU_GLOBAL_BUILTINS = new Set([
    "assert", "error", "getfenv", "getmetatable", "ipairs", "loadstring", "newproxy", "next",
    "pairs", "pcall", "print", "rawequal", "rawget", "rawlen", "rawset", "require", "select",
    "setfenv", "setmetatable", "tonumber", "tostring", "type", "typeof", "unpack", "warn", "xpcall",
    "gcinfo", "collectgarbage", "delay", "elapsedTime", "spawn", "tick", "time", "version", "wait",
]);

export const HIGHER_ORDER_DEF_WRAPPERS = new Set(["debounce", "throttle", "compute", "memoize", "wrap"]);

/** If `src[bracketIdx]` starts a Lua/Luau long bracket `[=*[`, return the index just after its matching `]=*]`, else -1. */
export function scanLuauLongBracketEnd(src, bracketIdx) {
    if (src[bracketIdx] !== "[")
        return -1;
    let j = bracketIdx + 1;
    let eqs = 0;
    while (j < src.length && src[j] === "=") {
        eqs++;
        j++;
    }
    if (src[j] !== "[")
        return -1;
    const close = "]" + "=".repeat(eqs) + "]";
    const hit = src.indexOf(close, j + 1);
    return hit >= 0 ? hit + close.length : src.length;
}

function skipLuauQuotedString(src, i) {
    const quote = src[i];
    i++;
    while (i < src.length && src[i] !== quote && src[i] !== "\n") {
        if (src[i] === "\\")
            i++;
        i++;
    }
    if (i < src.length && src[i] === quote)
        i++;
    return i;
}

/** Replace strings and comments with line-preserving placeholders before regex normalization. */
export function maskLuauProtectedSpans(src) {
    const saved = [];
    let out = "";
    let last = 0;
    let i = 0;
    const stash = (start, end) => {
        const raw = src.slice(start, end);
        const nl = (raw.match(/\n/g) || []).length;
        const idx = saved.length;
        saved.push(raw);
        out += src.slice(last, start) + `\uE8F0${idx}${"\n".repeat(nl)}\uE8F1`;
        last = end;
    };
    while (i < src.length) {
        const ch = src[i];
        if (ch === '"' || ch === "'" || ch === "`") {
            const end = skipLuauQuotedString(src, i);
            stash(i, end);
            i = end;
            continue;
        }
        if (ch === "-" && src[i + 1] === "-") {
            const blkEnd = scanLuauLongBracketEnd(src, i + 2);
            if (blkEnd >= 0) {
                stash(i, blkEnd);
                i = blkEnd;
                continue;
            }
            const lineStart = i;
            while (i < src.length && src[i] !== "\n")
                i++;
            stash(lineStart, i);
            continue;
        }
        if (ch === "[") {
            const strEnd = scanLuauLongBracketEnd(src, i);
            if (strEnd >= 0) {
                stash(i, strEnd);
                i = strEnd;
                continue;
            }
        }
        i++;
    }
    return { text: out + src.slice(last), saved };
}

function skipLuauCommentOrLiteral(src, i) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`")
        return skipLuauQuotedString(src, i);
    if (ch === "-" && src[i + 1] === "-") {
        const blkEnd = scanLuauLongBracketEnd(src, i + 2);
        if (blkEnd >= 0)
            return blkEnd;
        let end = i + 2;
        while (end < src.length && src[end] !== "\n")
            end++;
        return end;
    }
    if (ch === "[")
        return scanLuauLongBracketEnd(src, i);
    return -1;
}

function findMatchingTypeofEnd(src, startIdx) {
    let i = startIdx;
    let depth = 1;
    while (i < src.length && depth > 0) {
        const skipped = skipLuauCommentOrLiteral(src, i);
        if (skipped >= 0) {
            i = skipped;
            continue;
        }
        if (src[i] === "(")
            depth++;
        else if (src[i] === ")")
            depth--;
        i++;
    }
    return depth === 0 ? i : -1;
}

function stripBalancedTypeof(src) {
    const re = /(::|[:|&<,={(]|->)\s*typeof\s*\(/g;
    let out = "";
    let last = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
        const start = m.index + m[1].length;
        const end = findMatchingTypeofEnd(src, re.lastIndex);
        if (end < 0)
            continue;
        const newlines = (src.slice(start, end).match(/\n/g) || []).join("");
        out += src.slice(last, start) + " any" + newlines;
        last = end;
        re.lastIndex = end;
    }
    return out + src.slice(last);
}

function stripTypeParamDefaults(inner) {
    let out = "";
    let i = 0;
    while (i < inner.length) {
        if (inner[i] === "=") {
            i++;
            let depth = 0;
            while (i < inner.length) {
                const ch = inner[i];
                if (ch === "{" || ch === "(" || ch === "<")
                    depth++;
                else if (ch === "}" || ch === ")" || ch === ">") {
                    if (depth === 0)
                        break;
                    depth--;
                }
                else if (ch === "," && depth === 0) {
                    break;
                }
                i++;
            }
        }
        else {
            out += inner[i++];
        }
    }
    return out;
}

function isRawTypeofTypeContext(rawSource, matchIndex, hasFieldColon) {
    if (hasFieldColon)
        return true;
    const before = rawSource.slice(Math.max(0, matchIndex - 240), matchIndex).trimEnd();
    if (/(?:::|:(?!=)|->|[|&<])\s*$/.test(before))
        return true;
    const stmtTail = before.slice(Math.max(0, before.lastIndexOf("\n") - 80));
    if (/(?:^|[\n;])\s*(?:export\s+)?type\s+[A-Za-z_]\w*[\s\S]*$/.test(stmtTail))
        return true;
    return /:\s*[^=\n]*$/.test(before);
}

function unmaskLuauText(text, saved) {
    if (!saved || saved.length === 0)
        return text;
    return text.replace(/\uE8F0(\d+)\n*\uE8F1/g, (_, idx) => saved[Number(idx)] ?? "");
}

function lineNumberAtOffset(text, offset) {
    let line = 1;
    for (let i = 0; i < offset; i++) {
        if (text.charCodeAt(i) === 10)
            line++;
    }
    return line;
}

/**
 * Extract `require(...)` inside `typeof(...)` before `stripBalancedTypeof` replaces them with `any`.
 */
export function extractTypeofRequires(maskedSource, saved = null) {
    const results = [];
    const re = /(?:([A-Za-z_]\w*)\s*:\s*)?typeof\s*\(\s*require\s*\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)\s*\)/g;
    let m;
    while ((m = re.exec(maskedSource)) !== null) {
        const rawArg = unmaskLuauText(m[2], saved).trim();
        const strMatch = /^["']([^"'\n]+)["']$/.exec(rawArg);
        const typeOnly = isRawTypeofTypeContext(maskedSource, m.index, Boolean(m[1]));
        results.push({
            field: m[1] || null,
            spec: strMatch ? strMatch[1].trim() : null,
            argExpr: strMatch ? null : rawArg,
            typeOnly,
            line: lineNumberAtOffset(maskedSource, m.index),
        });
    }
    return results;
}

function normalizeGenericStringLiterals(text, saved) {
    let cur = text;
    for (let pass = 0; pass < 16; pass++) {
        let changed = false;
        const next = cur.replace(
            /(\b[A-Za-z_]\w*<[A-Za-z0-9_.,\s]*)(?:"[^"\n]*"|\uE8F0(\d+)\uE8F1)/g,
            (full, pre, tokIdx) => {
                if (tokIdx !== undefined) {
                    const rawTok = saved?.[Number(tokIdx)] ?? "";
                    if (!rawTok.startsWith('"') && !rawTok.startsWith("'"))
                        return full;
                }
                changed = true;
                return `${pre}string`;
            },
        );
        cur = next;
        if (!changed)
            break;
    }
    return cur;
}

const AMBIENT_BLOCK_START_RE = /^([ \t]*)declare[ \t]+(?:extern[ \t]+type|class)[ \t]+([A-Za-z_]\w*)(?:[ \t]+extends[ \t]+(?:(?!\b(?:with|end)\b)[\w.<>, \t])+?)?(?:[ \t]+with)?(?:[ \t]+(end))?[ \t]*$/;
const AMBIENT_METHOD_HEAD_RE = /^([ \t]*)function[ \t]+([A-Za-z_]\w*)[ \t]*(?:<[^>\n]*>)?[ \t]*\(/;
const AMBIENT_FN_HEAD_RE = /^([ \t]*)declare[ \t]+function[ \t]+([A-Za-z_]\w*)[ \t]*(?:<[^>\n]*>)?[ \t]*\(/gm;

/**
 * Rewrite `.d.luau` `declare extern type ... with ... end` and `declare class ... end`
 * blocks into line-preserving `export type Name = { ... }` aliases so tree-sitter-luau
 * parses ambient declaration files linearly without GLR error-recovery blowup.
 */
function normalizeAmbientExternBlocks(src) {
    if (!/\bdeclare[ \t]+(?:extern[ \t]+type|class)\b/.test(src))
        return src;
    const lines = src.split("\n");
    let inBlock = false;
    let braceDepth = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!inBlock) {
            const start = AMBIENT_BLOCK_START_RE.exec(line);
            if (!start)
                continue;
            const [, lead, name, inlineEnd] = start;
            if (inlineEnd) {
                lines[i] = `${lead}export type ${name} = {}`;
            }
            else {
                lines[i] = `${lead}export type ${name} = {`;
                inBlock = true;
                braceDepth = 0;
            }
            continue;
        }
        const trimmed = line.trim();
        if (braceDepth === 0 && trimmed === "end") {
            lines[i] = line.replace(/\bend\b/, "}");
            inBlock = false;
            continue;
        }
        if (!trimmed || trimmed.startsWith("@") || trimmed.startsWith("\uE8F0"))
            continue;
        if (braceDepth === 0) {
            const method = AMBIENT_METHOD_HEAD_RE.exec(line);
            if (method) {
                const [, lead, mName] = method;
                lines[i] = `${lead}${mName}: (...any) -> any,`;
                continue;
            }
        }
        for (let ci = 0; ci < line.length; ci++) {
            const ch = line[ci];
            if (ch === "{") braceDepth++;
            else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        }
        if (braceDepth === 0 && !/[,;{(\[&|]\s*$/.test(trimmed))
            lines[i] = `${line},`;
    }
    return lines.join("\n");
}

/** Rewrite single-line `declare function name(...)` (including nested parens/generics) without splitting line numbers. */
function normalizeAmbientDeclareFunctions(src) {
    if (!/\bdeclare[ \t]+function\b/.test(src))
        return src;
    return src.replace(AMBIENT_FN_HEAD_RE, (full, lead, name, offset) => {
        const lineEnd = src.indexOf("\n", offset);
        const tailEnd = lineEnd >= 0 ? lineEnd : src.length;
        const rest = src.slice(offset + full.length, tailEnd);
        let depth = 1;
        let i = 0;
        for (; i < rest.length && depth > 0; i++) {
            if (rest[i] === "(") depth++;
            else if (rest[i] === ")") depth--;
        }
        if (depth !== 0)
            return full;
        return `${lead}local function ${name}() end --`;
    });
}

/**
 * Line-preserving pre-parse normalizer so tree-sitter-luau 1.2.0 (2023) parses
 * 2024-2026 Luau constructs without collapsing files into ERROR nodes.
 * Preserves exact line numbers (`startPosition.row` / `endPosition.row`).
 */
export function normalizeLuauForParse(src, preMasked = null) {
    const { text: masked, saved } = preMasked ?? maskLuauProtectedSpans(src);
    let normalized = normalizeAmbientDeclareFunctions(normalizeAmbientExternBlocks(stripBalancedTypeof(masked)))
        // 1. Luau 2024+ `export type function` / `type function` -> `local function`
        .replace(/^(\s*)(?:export\s+)?type\s+function\b/gm, "$1local function")
        // 2. Ambient `.d.luau` `declare x:`
        .replace(/^(\s*)declare\s+([A-Za-z_]\w*)\s*:\s*([^\n]+)/gm, "$1local $2: $3")
        // 3. Luau `@native` / `@checked` / `@deprecated` / `@[native, checked]` attributes (space-padded to keep byte offsets exact)
        .replace(/^([ \t]*)(@\[[^\]\n]*\]|@[A-Za-z_]\w*(?:[ \t]*(?:\([^)\n]*\)|\{[^}\n]*\}))?)/gm, (_, lead, attr) =>
            lead + " ".repeat(attr.length)
        )
        // 3b. Luau 2026 `const` declarations (`const x = ...` / `const function f(...)` -> `local`, exact 5-to-5 bytes)
        .replace(/(^|[;\n][ \t]*|\b(?:then|do|else|repeat)[ \t]+|\)[ \t]+)const(?=[ \t]+[A-Za-z_])/gm, "$1local")
        // 4. Luau `read` / `write` table property modifier (space-padded to keep byte offsets exact)
        .replace(/(^[ \t]*|[{;,|][ \t]*)(read|write)(?=[ \t]+[A-Za-z_\[])/gm, (_, lead, kw) =>
            lead + " ".repeat(kw.length)
        )
        // 5. Generic type parameter defaults on `type Foo<T = ...> =` header lines
        .replace(/^(\s*(?:export\s+)?type\s+[A-Za-z_]\w*\s*<)([^\n]+)(>\s*=)/gm, (_, pre, inner, post) =>
            pre + stripTypeParamDefaults(inner) + post
        )
        // 6. Generic function type on a table field, type alias, or parenthesized union (`foo: <T>(...) -> ...`)
        .replace(/([:=|&(]\s*)<[^>\n]+>(?=\s*\()/g, "$1")
        // 7. Anonymous generic function expression (`function<T>(...)` -> `function(...)`)
        .replace(/\bfunction\s*<[^>\n]+>(?=\s*\()/g, "function")
        // 8. Explicit generic call instantiation (`foo<<string>>(` or `foo<<A, B<C>>>(` -> `foo(`)
        .replace(/<<[^\r\n>]+(?:>[^\r\n>]+)*>>(?=\s*[\(\{"'`])/g, "");
    // 9. String literal singleton types inside generic type arguments (`Props<"Frame", ...>` -> `Props<string, ...>`)
    normalized = normalizeGenericStringLiterals(normalized, saved)
        // 10. Generic type packs `<A..., R...>` or `<T...>` on functions/types
        .replace(/<([^>\n]*\.\.\.[^>\n]*)>/g, "")
        // 11. Variadic type pack return/param `(A...) -> R...`, `): R...`, `-> ...any`
        .replace(/\(\s*[A-Za-z_]\w*\.\.\.\s*\)/g, "(...any)")
        .replace(/(->|\)\s*:)\s*(?:[A-Za-z_]\w*\.\.\.|\.\.\.\s*[A-Za-z_]\w*)/g, "$1 any")
        .replace(/\.\.\.\s*:\s*[A-Za-z_]\w*\.\.\./g, "...: any")
        // 12. Mixed unnamed/named parameter in function type `(T, T: any) -> boolean`
        .replace(/\(\s*([A-Za-z_]\w*)\s*,\s*\1\s*:\s*any\s*\)/g, "($1, $1)")
        // 13. Trailing comma in `for _, in expr do`
        .replace(/\bfor\s+([A-Za-z_]\w*)\s*,\s+in\b/g, "for $1 in")
        // 14. Builtin/reserved type keywords used as field/param names in type contexts (`thread:`, `type:`, etc.)
        .replace(/(^|[({,;\n]\s*|\blocal\s+)\b(thread|number|string|boolean|type|export|typeof)(\s*:(?!:|=)(?!\s*[A-Za-z_]\w*\s*[\({"'`\[]))/gm, "$1$2_$3")
        // 15. Nested generic closing `>>` -> `> >` (repeat twice for `>>>`)
        .replace(/>>(?![=>])/g, "> >")
        .replace(/>>(?![=>])/g, "> >");
    return unmaskLuauText(normalized, saved);
}

/** Parse normalized Luau source with cached WASM tree-sitter parser. */
export function parseLuauSyntaxTree(normSource, entry, tsMod, parseMeta = null) {
    try {
        let parser = LUAU_PARSERS.get(entry.language);
        if (!parser) {
            parser = new tsMod.Parser();
            parser.setLanguage(entry.language);
            LUAU_PARSERS.set(entry.language, parser);
        }
        const { tree, timedOut, timeoutMs } = parseTreeWithTimeout(parser, normSource, PARSE_CHUNK);
        if (timedOut) {
            if (parseMeta && typeof parseMeta === "object") {
                parseMeta.timedOut = true;
                parseMeta.timeoutMs = timeoutMs;
            }
            return null;
        }
        return tree;
    }
    catch (err) {
        throw new Error(`luau grammar threw: ${err instanceof Error ? err.message : String(err)}`);
    }
}
