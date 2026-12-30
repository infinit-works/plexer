export const LUAU_PRIMITIVE_TYPES = new Set([
    "any",
    "unknown",
    "never",
    "nil",
    "boolean",
    "number",
    "string",
    "thread",
    "buffer",
    "vector",
]);
export const LUAU_CONSTRUCTOR_NAMES = new Set(["new", "create", "from", "default", "getInstance"]);
export const HIGHER_ORDER_DEF_WRAPPERS = new Set(["debounce", "throttle", "compute", "memoize", "wrap"]);
export const LUAU_STDLIB_TABLES = new Set([
    "table",
    "string",
    "math",
    "bit32",
    "buffer",
    "task",
    "coroutine",
    "utf8",
    "os",
    "debug",
    "Instance",
    "Vector2",
    "Vector3",
    "Vector2int16",
    "Vector3int16",
    "CFrame",
    "Color3",
    "BrickColor",
    "UDim",
    "UDim2",
    "Rect",
    "Region3",
    "Region3int16",
    "Ray",
    "NumberRange",
    "NumberSequence",
    "NumberSequenceKeypoint",
    "ColorSequence",
    "ColorSequenceKeypoint",
    "PhysicalProperties",
    "OverlapParams",
    "RaycastParams",
    "TweenInfo",
    "DateTime",
    "Random",
    "Axes",
    "Faces",
    "Font",
    "SharedTable",
    "CatalogSearchParams",
    "DockWidgetPluginGuiInfo",
    "PathWaypoint",
    "Enum",
    "game",
    "workspace",
    "script",
    "plugin",
]);
export const LUAU_GLOBAL_BUILTINS = new Set([
    "assert",
    "error",
    "getfenv",
    "getmetatable",
    "ipairs",
    "loadstring",
    "newproxy",
    "next",
    "pairs",
    "pcall",
    "print",
    "rawequal",
    "rawget",
    "rawlen",
    "rawset",
    "require",
    "select",
    "setfenv",
    "setmetatable",
    "tonumber",
    "tostring",
    "type",
    "typeof",
    "unpack",
    "warn",
    "xpcall",
    "gcinfo",
    "collectgarbage",
    "delay",
    "elapsedTime",
    "spawn",
    "tick",
    "time",
    "version",
    "wait",
]);

function scanLongBracketEnd(src, idx) {
    if (src[idx] !== "[") return -1;
    let j = idx + 1;
    while (j < src.length && src[j] === "=") j++;
    if (src[j] !== "[") return -1;
    const close = `]${"=".repeat(j - idx - 1)}]`,
        hit = src.indexOf(close, j + 1);
    return hit >= 0 ? hit + close.length : src.length;
}

function skipCommentOrLiteral(src, i) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
        let j = i + 1;
        while (j < src.length && src[j] !== ch && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
        return j < src.length && src[j] === ch ? j + 1 : j;
    }
    if (ch === "-" && src[i + 1] === "-") {
        const blk = scanLongBracketEnd(src, i + 2);
        if (blk >= 0) return blk;
        const nl = src.indexOf("\n", i + 2);
        return nl >= 0 ? nl : src.length;
    }
    return ch === "[" ? scanLongBracketEnd(src, i) : -1;
}

function chooseLuauSentinels(src) {
    let open = "\uE8F0",
        close = "\uE8F1";
    let salt = 0;
    while (src.includes(open) || src.includes(close)) {
        salt++;
        open = `\uE8F0${salt}\uE8F2`;
        close = `\uE8F1${salt}\uE8F3`;
    }
    return {
        open,
        close,
        re: new RegExp(`${open}(\\d+)\\n*${close}`, "g"),
        startRe: new RegExp(`${open}(\\d+)${close}`, "g"),
    };
}

export function maskLuauProtectedSpans(src) {
    const saved = [];
    const { open, close, re } = chooseLuauSentinels(src);
    let out = "",
        last = 0,
        i = 0;
    while (i < src.length) {
        const end = skipCommentOrLiteral(src, i);
        if (end >= 0) {
            const raw = src.slice(i, end),
                nl = (raw.match(/\n/g) || []).length;
            out += src.slice(last, i) + `${open}${saved.length}${"\n".repeat(nl)}${close}`;
            saved.push(raw);
            last = i = end;
        } else i++;
    }
    return { text: out + src.slice(last), saved, open, close, re };
}

const unmaskLuauText = (text, saved, maskedRe = null) =>
    saved?.length ? text.replace(maskedRe ?? /\uE8F0(\d+)\n*\uE8F1/g, (_, idx) => saved[Number(idx)] ?? "") : text;

function stripBalancedTypeof(src, recordList = null, saved = null, maskedRe = null) {
    const re = /(::|[:|&<,={(]|->)\s*typeof\s*\(/g;
    let out = "",
        last = 0,
        seq = 0,
        m;
    while ((m = re.exec(src)) !== null) {
        const start = m.index + m[1].length;
        const innerStart = re.lastIndex;
        let i = innerStart,
            depth = 1;
        while (i < src.length && depth > 0) {
            const sk = skipCommentOrLiteral(src, i);
            if (sk >= 0) {
                i = sk;
                continue;
            }
            if (src[i] === "(") depth++;
            else if (src[i] === ")") depth--;
            i++;
        }
        if (depth !== 0) continue;
        const id = `__plx_typeof_${recordList ? recordList.length : seq++}`;
        if (recordList) {
            const rawInner = unmaskLuauText(src.slice(innerStart, i - 1), saved, maskedRe);
            recordList.push({ id, inner: rawInner });
        }
        out += `${src.slice(last, start)} ${id}${(src.slice(start, i).match(/\n/g) || []).join("")}`;
        last = re.lastIndex = i;
    }
    return out + src.slice(last);
}

function stripTypeParamDefaults(inner) {
    let out = "",
        i = 0;
    while (i < inner.length) {
        if (inner[i] !== "=") {
            out += inner[i++];
            continue;
        }
        i++;
        let depth = 0;
        while (i < inner.length) {
            const ch = inner[i];
            if (ch === "{" || ch === "(" || ch === "<") depth++;
            else if (ch === "}" || ch === ")" || ch === ">") {
                if (depth === 0) break;
                depth--;
            } else if (ch === "," && depth === 0) break;
            i++;
        }
    }
    return out;
}

export function extractTypeofRequires(maskedSource, saved = null, maskedRe = null) {
    const results = [];
    const re = /(?:([A-Za-z_]\w*)\s*:\s*)?typeof\s*\(\s*require\s*\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)\s*\)/g;
    let m;
    while ((m = re.exec(maskedSource)) !== null) {
        const rawArg = unmaskLuauText(m[2], saved, maskedRe).trim();
        const strMatch = /^["']([^"'\n]+)["']$/.exec(rawArg);
        const before = maskedSource.slice(Math.max(0, m.index - 240), m.index).trimEnd();
        const stmtTail = before.slice(Math.max(0, before.lastIndexOf("\n") - 80));
        const typeOnly =
            Boolean(m[1]) ||
            /(?:::|:(?!=)|->|[|&<])\s*$/.test(before) ||
            /(?:^|[\n;])\s*(?:export\s+)?type\s+[A-Za-z_]\w*[\s\S]*$/.test(stmtTail) ||
            /:\s*[^=\n]*$/.test(before);
        let line = 1;
        for (let i = 0; i < m.index; i++) if (maskedSource.charCodeAt(i) === 10) line++;
        results.push({
            field: m[1] || null,
            spec: strMatch ? strMatch[1].trim() : null,
            argExpr: strMatch ? null : rawArg,
            typeOnly,
            line,
        });
    }
    return results;
}

const AMBIENT_BLOCK_START_RE =
    /^([ \t]*)declare[ \t]+(?:extern[ \t]+type|class)[ \t]+([A-Za-z_]\w*)(?:[ \t]+extends[ \t]+(?:(?!\b(?:with|end)\b)[\w.<>, \t])+?)?(?:[ \t]+with)?(?:[ \t]+(end))?[ \t]*$/;
const AMBIENT_METHOD_HEAD_RE = /^([ \t]*)function[ \t]+([A-Za-z_]\w*)[ \t]*(?:<[^>\n]*>)?[ \t]*\(/;
const AMBIENT_FN_HEAD_RE = /^([ \t]*)declare[ \t]+function[ \t]+([A-Za-z_]\w*)[ \t]*(?:<[^>\n]*>)?[ \t]*\(/gm;

function normalizeAmbientExternBlocks(src, openSentinel = "\uE8F0") {
    if (!/\bdeclare[ \t]+(?:extern[ \t]+type|class)\b/.test(src)) return src;
    const lines = src.split("\n");
    let inBlock = false,
        braceDepth = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i],
            trimmed = line.trim();
        if (inBlock) {
            if (braceDepth === 0 && trimmed === "end") {
                inBlock = false;
                lines[i] = line.replace(/\bend\b/, "}");
                continue;
            }
            if (!trimmed || trimmed.startsWith("@") || trimmed.startsWith(openSentinel)) continue;
            const method = braceDepth === 0 ? AMBIENT_METHOD_HEAD_RE.exec(line) : null;
            if (method) {
                lines[i] = `${method[1]}${method[2]}: (...any) -> any,`;
                continue;
            }
            for (let ci = 0; ci < line.length; ci++) {
                if (line[ci] === "{") braceDepth++;
                else if (line[ci] === "}") braceDepth = Math.max(0, braceDepth - 1);
            }
            if (braceDepth === 0 && !/[,;{(\[&|]\s*$/.test(trimmed)) lines[i] = `${line},`;
            continue;
        }
        const start = AMBIENT_BLOCK_START_RE.exec(line);
        if (!start) continue;
        lines[i] = start[3] ? `${start[1]}export type ${start[2]} = {}` : `${start[1]}export type ${start[2]} = {`;
        if (!start[3]) {
            inBlock = true;
            braceDepth = 0;
        }
    }
    return lines.join("\n");
}

function normalizeAmbientDeclareFunctions(src) {
    if (!/\bdeclare[ \t]+function\b/.test(src)) return src;
    return src.replace(AMBIENT_FN_HEAD_RE, (full, lead, name, offset) => {
        const lineEnd = src.indexOf("\n", offset),
            rest = src.slice(offset + full.length, lineEnd >= 0 ? lineEnd : src.length);
        let depth = 1;
        for (let i = 0; i < rest.length && depth > 0; i++) {
            if (rest[i] === "(") depth++;
            else if (rest[i] === ")") depth--;
        }
        return depth === 0 ? `${lead}local function ${name}() end --` : full;
    });
}

function normalizeGenericStringLiterals(text, saved, openSentinel = "\uE8F0", closeSentinel = "\uE8F1") {
    const rx = new RegExp(
        `(\\b[A-Za-z_]\\w*<[A-Za-z0-9_.,\\s]*)(?:"[^"\\n]*"|${openSentinel}(\\d+)${closeSentinel})`,
        "g",
    );
    let cur = text;
    for (let pass = 0; pass < 16; pass++) {
        let changed = false;
        cur = cur.replace(rx, (full, pre, tokIdx) => {
            if (tokIdx !== undefined) {
                const raw = saved?.[Number(tokIdx)] ?? "";
                if (!raw.startsWith('"') && !raw.startsWith("'")) return full;
            }
            changed = true;
            return `${pre}string`;
        });
        if (!changed) break;
    }
    return cur;
}

export function normalizeLuauForParse(src, preMasked = null, typeofRecords = null) {
    const {
        text: masked,
        saved,
        open = "\uE8F0",
        close = "\uE8F1",
        re: maskedRe = null,
    } = preMasked ?? maskLuauProtectedSpans(src);
    let normalized = normalizeAmbientDeclareFunctions(
        normalizeAmbientExternBlocks(stripBalancedTypeof(masked, typeofRecords, saved, maskedRe), open),
    )
        .replace(/^(\s*)(?:export\s+)?type\s+function\b/gm, "$1local function")
        .replace(/^(\s*)declare\s+([A-Za-z_]\w*)\s*:\s*([^\n]+)/gm, "$1local $2: $3")
        .replace(
            /^([ \t]*)(@\[[^\]\n]*\]|@[A-Za-z_]\w*(?:[ \t]*(?:\([^)\n]*\)|\{[^}\n]*\}))?)/gm,
            (_, lead, attr) => lead + " ".repeat(attr.length),
        )
        .replace(/(^|[;\n][ \t]*|\b(?:then|do|else|repeat)[ \t]+|\)[ \t]+)const(?=[ \t]+[A-Za-z_])/gm, "$1local")
        .replace(
            /(^[ \t]*|[{;,|][ \t]*)(read|write)(?=[ \t]+[A-Za-z_\[])/gm,
            (_, lead, kw) => lead + " ".repeat(kw.length),
        )
        .replace(
            /^(\s*(?:export\s+)?type\s+[A-Za-z_]\w*\s*<)([^\n]+)(>\s*=)/gm,
            (_, pre, inner, post) => pre + stripTypeParamDefaults(inner) + post,
        )
        .replace(/([:=|&(]\s*)<[^>\n]+>(?=\s*\()/g, "$1")
        .replace(/\bfunction\s*<[^>\n]+>(?=\s*\()/g, "function")
        .replace(/<<[^\r\n>]+(?:>[^\r\n>]+)*>>(?=\s*[\(\{"'`])/g, "");
    normalized = normalizeGenericStringLiterals(normalized, saved, open, close)
        .replace(/<([^>\n]*\.\.\.[^>\n]*)>/g, "")
        .replace(/([(,]\s*)[A-Za-z_]\w*\.\.\.(?=\s*\))/g, "$1...any")
        .replace(/(->|\)\s*:)\s*(?:[A-Za-z_]\w*\.\.\.|\.\.\.\s*[A-Za-z_]\w*)/g, "$1 any")
        .replace(/\.\.\.\s*:\s*[A-Za-z_]\w*\.\.\./g, "...: any")
        .replace(/\(\s*([A-Za-z_]\w*)\s*,\s*\1\s*:\s*any\s*\)/g, "($1, $1)")
        .replace(/\bfor\s+([A-Za-z_]\w*)\s*,\s+in\b/g, "for $1 in")
        .replace(
            /(^|[({,;\n]\s*|\blocal\s+)\b(thread|number|string|boolean|type|export|typeof)(\s*:(?!:|=)(?!\s*[A-Za-z_]\w*\s*[\({"'`\[]))/gm,
            "$1$2_$3",
        )
        .replace(/>>(?![=>])/g, "> >")
        .replace(/>>(?![=>])/g, "> >");
    return unmaskLuauText(normalized, saved, maskedRe);
}
