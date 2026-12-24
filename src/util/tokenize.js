/** Pure zero-I/O tokenization, literal extraction, and morphological stemming. */
export const STOP = new Set(
    "the a an of to in is are how does do what where which that this it for on and or with i we get set use used using when why can from via into between based by as at be".split(" "),
);
const PROTECTED_ING = new Set(
    "string spring thing bring ring king ping sing wing cling fling sling sting swing wring anything nothing something everything".split(" "),
);
const PROTECTED_ER_OR = new Set(
    "number member buffer header footer render filter trigger center master cluster counter integer docker folder pointer order error color vector cursor tensor mirror anchor author vendor factor sensor sector".split(" "),
);
const COMPOUND_STEMS = new Map([
    ["uint", ["unsign", "integ", "integer"]], ["sint", ["sign", "integ", "integer"]],
    ["mtime", ["modify", "time"]], ["prop", ["property"]], ["props", ["property"]],
]);
function normalizeId(text) {
    if (!/[A-Z]/.test(text)) return text.toLowerCase();
    return text.replace(/([A-Z]+)([A-Z](?:[a-rt-z]|s[a-z]))/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

function hasAsciiInRange(text, min, max) {
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c >= min && c <= max) return true;
    }
    return false;
}

const splitTokens = (text) => (text && typeof text === "string" ? normalizeId(text).split(/[^a-z0-9]+/) : []);
export const tokenize = (text) => splitTokens(text).filter((t) => t.length > 1 && !STOP.has(t));
export const tokenizeExact = (text) => splitTokens(text).filter((t) => t.length >= 2);
export const isTokenDroppedByTokenize = (tok) => !tok || tok.length <= 1 || STOP.has(tok) || !hasAsciiInRange(tok, 97, 122);

export function tokenizeRegularAndExact(text, regularMap = null, exactMap = null) {
    if (!text || typeof text !== "string") return;
    for (const t of splitTokens(text)) {
        if (t.length < 2) continue;
        const isStop = STOP.has(t);
        if (regularMap && !isStop) regularMap.set(t, (regularMap.get(t) ?? 0) + 1);
        if (exactMap && (isStop || !hasAsciiInRange(t, 97, 122))) exactMap.set(t, (exactMap.get(t) ?? 0) + 1);
    }
}

const QUOTED_LITERAL_RE = /'([^'\\\n]{3,120})'|"([^"\\\n]{3,120})"|`([^`\\\n]{3,120})`/g;
const QUOTED_FLAG_RE = /(?:^|\s)(--?[a-zA-Z][a-zA-Z0-9_-]*)(?=$|[\s=])/g;
const PRIMITIVE_TYPE_ANN_RE = /:(?:string|number|boolean|any|void|null|undefined|int|str|bool|float|usize|u32|i32)\b/i;
const REGEX_LITERAL_RE = /^\/[^/\n]+\/(?:[dgimsuvy]{1,6})?$/;
const STRUCTURED_PATTERNS = [
    { kind: "flag", re: /(?:^|[\s(,[\]{}"'`=])(--[a-z][a-zA-Z0-9_-]*)/g, hint: "--" },
    { kind: "colon", re: /\b([a-zA-Z][a-zA-Z0-9_.-]{0,31}:[a-zA-Z0-9_.*:/-]{1,48})/g, hint: ":" },
    { kind: "path", re: /(?:^|[\s"'(`=,:])(\/(?:[a-zA-Z0-9_.:*{}-]+\/?)+)/g, hint: "/" },
    { kind: "const", re: /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|E[A-Z]{3,}[A-Z0-9]*|[A-Z]{2,}[0-9]{2,})\b/g, hint: null },
];

export function extractLiterals(text) {
    if (!text || typeof text !== "string") return [];
    const out = [], seen = new Set();
    const record = (offset, raw) => {
        const tok = raw ? raw.trim().toLowerCase() : "";
        const key = `${offset}:${tok}`;
        if (tok.length < 3 || tok.length > 64 || !/[a-z0-9]/.test(tok) || seen.has(key)) return;
        seen.add(key);
        out.push(tok);
    };
    if (/['"`]/.test(text)) {
        QUOTED_LITERAL_RE.lastIndex = 0;
        for (const m of text.matchAll(QUOTED_LITERAL_RE)) {
            const inner = (m[1] ?? m[2] ?? m[3] ?? "").trim();
            if (!inner) continue;
            const startOff = (m.index ?? 0) + 1;
            if (!/\s/.test(inner)) {
                if (!inner.startsWith("//") && !inner.startsWith("${")) record(startOff, inner);
                continue;
            }
            if (inner.length <= 48 && inner.split(/\s+/).length <= 4 && !inner.includes("${")) record(startOff, inner.replace(/\s+/g, " "));
            QUOTED_FLAG_RE.lastIndex = 0;
            for (const fm of inner.matchAll(QUOTED_FLAG_RE)) record(startOff + (fm.index ?? 0) + fm[0].indexOf(fm[1]), fm[1]);
        }
    }
    for (let pIdx = 0; pIdx < STRUCTURED_PATTERNS.length; pIdx++) {
        const { kind, re, hint } = STRUCTURED_PATTERNS[pIdx];
        if (hint ? !text.includes(hint) : !hasAsciiInRange(text, 65, 90)) continue;
        re.lastIndex = 0;
        for (const m of text.matchAll(re)) {
            const raw = m[1];
            const off = (m.index ?? 0) + (raw ? m[0].indexOf(raw) : 0);
            if (!raw || raw.startsWith("//") || /^https?:$/.test(raw)) continue;
            if (kind === "colon" && PRIMITIVE_TYPE_ANN_RE.test(raw)) continue;
            if ((kind === "flag" || kind === "path") && /(?:^|\s)(?:\/\/|--(?:\s|$))/.test(text.slice(text.lastIndexOf("\n", off - 1) + 1, off))) continue;
            if (kind === "path") {
                const prev = off > 0 ? text[off - 1] : "";
                const quoted = (prev === '"' || prev === "'" || prev === "`") && text[off + raw.length] === prev;
                if (raw.includes("/*") || raw.includes("*/") || (!quoted && REGEX_LITERAL_RE.test(raw))) continue;
            }
            record(off, raw);
        }
    }
    return out;
}

const STEM_MEMO = new Map();
function stripStemInflection(raw) {
    let w = raw.length > 4 && raw.endsWith("ies") ? `${raw.slice(0, -3)}y`
        : raw.length > 4 && /(ches|shes|xes|zes|ses)$/.test(raw) ? raw.slice(0, -2)
        : raw.length > 3 && raw.endsWith("s") && !/(ss|us|is)$/.test(raw) ? raw.slice(0, -1) : raw;
    if (w.length > 5 && w.endsWith("ing") && !PROTECTED_ING.has(w) && /[aeiouy]/.test(w.slice(0, -3))) {
        w = w.slice(0, -3);
        return /([bcdgklmnprstvz])\1$/.test(w) ? w.slice(0, -1) : w;
    }
    if (w.length > 5 && w.endsWith("tion")) return w.slice(0, -3);
    if (w.length > 4 && w.endsWith("ed")) {
        w = w.slice(0, -2);
        if (w.endsWith("i")) return `${w.slice(0, -1)}y`;
        return /([bcdgklmnprstvz])\1$/.test(w) ? w.slice(0, -1) : w;
    }
    if (w.length > 5 && /(er|or)$/.test(w) && !PROTECTED_ER_OR.has(w)) {
        w = w.slice(0, -2);
        if (/([bdgkmnprt])\1$/.test(w)) w = w.slice(0, -1);
    }
    return w;
}

export function stemToken(raw) {
    if (!raw || raw.length <= 3) return raw;
    const cached = STEM_MEMO.get(raw);
    if (cached !== undefined) return cached;
    let w = stripStemInflection(raw);
    if (w.length > 4 && w.endsWith("e") && !w.endsWith("ee")) w = w.slice(0, -1);
    if (w.length > 6 && w.endsWith("icat")) w = `${w.slice(0, -4)}y`;
    else if (w.length > 5 && w.endsWith("at")) w = w.slice(0, -2);
    if (STEM_MEMO.size >= 16384) STEM_MEMO.clear();
    STEM_MEMO.set(raw, w);
    return w;
}

export function stemCounts(tokenMap, targetMap = null) {
    const m = targetMap ? (targetMap.clear(), targetMap) : new Map();
    for (const [tok, count] of tokenMap) {
        const stem = stemToken(tok);
        if (count > (m.get(stem) ?? 0)) m.set(stem, count);
        const parts = COMPOUND_STEMS.get(tok);
        if (parts) for (const sub of parts) if (count > (m.get(sub) ?? 0)) m.set(sub, count);
    }
    return m;
}

export function counts(tokens, targetMap = null) {
    const m = targetMap ? (targetMap.clear(), targetMap) : new Map();
    for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
    return m;
}
