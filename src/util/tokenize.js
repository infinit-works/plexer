/** Pure zero-I/O tokenization, literal extraction, and morphological stemming. */
const STOP = new Set(
    "the a an of to in is are how does do what where which that this it for on and or with i we get set use used using when why can from via into between based by as at be".split(
        " ",
    ),
);
const PROTECTED_ING = new Set(
    "string spring thing bring ring king ping sing wing cling fling sling sting swing wring anything nothing something everything".split(
        " ",
    ),
);
const PROTECTED_ER_OR = new Set(
    "number member buffer header footer render filter trigger center master cluster counter integer docker folder pointer order error color vector cursor tensor mirror anchor author vendor factor sensor sector".split(
        " ",
    ),
);
const COMPOUND_STEMS = new Map([
    ["uint", ["unsign", "integ", "integer"]],
    ["sint", ["sign", "integ", "integer"]],
    ["mtime", ["modify", "time"]],
    ["prop", ["property"]],
    ["props", ["property"]],
]);
function normalizeId(text) {
    if (!/[A-Z]/.test(text)) return text.toLowerCase();
    return text
        .replace(/(?<![A-Z])([A-Z]+)([A-Z](?:[a-rt-z]|s[a-z]))/g, "$1 $2")
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase();
}

const splitTokens = (text) => (text && typeof text === "string" ? normalizeId(text).split(/[^a-z0-9]+/) : []);
export const tokenize = (text) => splitTokens(text).filter((t) => t.length > 1 && !STOP.has(t));

const STEM_MEMO = new Map();
/** The word before "-ing" or "-ed" was added: "running" to "run", "pacing" to "pace". */
function undoubled(w) {
    if (/([bcdgklmnprstvz])\1$/.test(w)) return w.length > 3 ? w.slice(0, -1) : w;
    return /^[^aeiou][aeiouy][^aeiouwxy]$/.test(w) ? `${w}e` : w;
}

function stripStemInflection(raw) {
    let w =
        raw.length > 4 && raw.endsWith("ies")
            ? `${raw.slice(0, -3)}y`
            : raw.length > 4 && /(ches|shes|xes|zes|ses)$/.test(raw)
              ? raw.slice(0, -2)
              : raw.length > 3 && raw.endsWith("s") && !/(ss|us|is)$/.test(raw)
                ? raw.slice(0, -1)
                : raw;
    if (w.length > 5 && w.endsWith("ing") && !PROTECTED_ING.has(w) && /[aeiouy]/.test(w.slice(0, -3))) {
        return undoubled(w.slice(0, -3));
    }
    if (w.length > 5 && w.endsWith("tion")) return w.slice(0, -3);
    if (w.length > 4 && w.endsWith("ed")) {
        w = w.slice(0, -2);
        if (w.endsWith("i")) return `${w.slice(0, -1)}y`;
        return undoubled(w);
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
