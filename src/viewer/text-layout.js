/**
 * Pretext-powered fast text measurement, code-aware multiline wrapping, and exact pixel-clamped
 * ellipsis engine for Canvas2D, layout sizing, and Treemap DOM tiles (zero hot-path reflow/measureText).
 */
import {
    pretextPrepareWithSegments,
    pretextMeasureNaturalWidth,
    pretextLayoutNextLine,
    pretextLayoutNextLineRange,
    pretextMaterializeLineRange,
    pretextClearCache,
} from "./vendor/pretext.js";

export const UI_FONT_STACK =
    '"Roboto Flex", "Roboto", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const MONO_FONT_STACK =
    '"JetBrains Mono", "Roboto Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const REF_FONT_PX = 16;
const MAX_PREPARED_CACHE = 8192;
const MAX_FIT_CACHE = 16384;
const preparedCache = new Map();
const fitCache = new Map();
const ellipsisWidthCache = new Map();

let pretextEngineMode = null; // null = untested, true = @chenglou/pretext active, false = headless fallback
let textLayoutEpoch = 1;

function lruGet(map, key) {
    const v = map.get(key);
    if (v === undefined) return undefined;
    map.delete(key);
    map.set(key, v);
    return v;
}

function lruSet(map, key, val, maxSize) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    if (map.size > maxSize) map.delete(map.keys().next().value);
}

function fontStackFor(family) {
    return family === "mono" ? MONO_FONT_STACK : UI_FONT_STACK;
}

function refFontString(weight, family) {
    return `${weight} ${REF_FONT_PX}px ${fontStackFor(family)}`;
}

function probePretextEngine() {
    if (pretextEngineMode !== null) return pretextEngineMode;
    try {
        const canCanvas =
            typeof OffscreenCanvas !== "undefined" ||
            (typeof document !== "undefined" &&
                typeof document.createElement === "function" &&
                Boolean(document.createElement("canvas")?.getContext?.("2d")));
        if (!canCanvas) {
            pretextEngineMode = false;
            return false;
        }
        const sample = pretextPrepareWithSegments("a", refFontString(500, "ui"));
        pretextEngineMode = Boolean(sample && Number.isFinite(pretextMeasureNaturalWidth(sample)));
    } catch {
        pretextEngineMode = false;
    }
    return pretextEngineMode;
}

/** For a test, because the browser decides which engine measures text. */
export function isPretextEngineActive() {
    return probePretextEngine();
}

function clearTextLayoutCaches() {
    textLayoutEpoch++;
    preparedCache.clear();
    fitCache.clear();
    ellipsisWidthCache.clear();
    if (pretextEngineMode === true) {
        try {
            pretextClearCache();
        } catch {
            /* ignore headless */
        }
    }
}

/** For the same test. */
export function resetTextEngineProbeForTests() {
    pretextEngineMode = null;
    clearTextLayoutCaches();
}

// Re-measure once web fonts settle so Pretext's cached widths match the loaded face.
if (typeof document !== "undefined" && document.fonts?.ready?.then) {
    document.fonts.ready
        .then(() => {
            clearTextLayoutCaches();
        })
        .catch(() => {});
}

/**
 * Insert invisible zero-width break opportunities (U+200B) at code identifier boundaries
 * (slashes, dots, hyphens, underscores, camelCase transitions) so Pretext wraps code names cleanly.
 */
export function insertCodeBreakHints(text) {
    if (!text || text.length < 6) return text;
    return text
        .replace(/([/._-])(?=[^\s/._-])/g, "$1\u200B")
        .replace(/([a-z0-9])([A-Z])/g, "$1\u200B$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1\u200B$2");
}

function estimateCharAdvanceRef(code, weight, family) {
    if (family === "mono") return 9.6;
    const wMul = weight >= 700 ? 1.04 : weight >= 600 ? 1.02 : 1.0;
    if (code === 32) return 4.2 * wMul;
    if (
        code === 105 ||
        code === 108 ||
        code === 106 ||
        code === 73 ||
        code === 46 ||
        code === 44 ||
        code === 58 ||
        code === 59 ||
        code === 39 ||
        code === 124
    )
        return 4.3 * wMul;
    if (code === 102 || code === 116 || code === 114 || code === 45 || code === 47 || code === 40 || code === 41)
        return 5.6 * wMul;
    if (code === 109 || code === 119 || code === 77 || code === 87) return 13.0 * wMul;
    if (code >= 65 && code <= 90) return 10.4 * wMul;
    if (code >= 48 && code <= 57) return 8.9 * wMul;
    if (code > 127) return 11.2 * wMul;
    return 8.5 * wMul;
}

function buildFallbackEntry(rawText, weight, family, breakable) {
    const text = breakable ? insertCodeBreakHints(rawText) : rawText;
    const widths = new Float32Array(text.length);
    let total = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        const w = code === 0x200b ? 0 : estimateCharAdvanceRef(code, weight, family);
        widths[i] = w;
        total += w;
    }
    return { mode: "fallback", text, rawText, widths, naturalW: total };
}

export function prepareLabelEntry(rawText, weight = 600, family = "ui", breakable = false) {
    const str = String(rawText ?? "");
    const key = `${family}:${weight}:${breakable ? 1 : 0}:${str}`;
    let entry = lruGet(preparedCache, key);
    if (entry) return entry;
    if (probePretextEngine()) {
        const input = breakable ? insertCodeBreakHints(str) : str;
        const prepared = pretextPrepareWithSegments(input, refFontString(weight, family));
        const naturalW = pretextMeasureNaturalWidth(prepared);
        entry = {
            mode: "pretext",
            prepared,
            rawText: str,
            naturalW,
            weight,
            family,
            breakable,
            epoch: textLayoutEpoch,
        };
    } else {
        entry = {
            ...buildFallbackEntry(str, weight, family, breakable),
            weight,
            family,
            breakable,
            epoch: textLayoutEpoch,
        };
    }
    lruSet(preparedCache, key, entry, MAX_PREPARED_CACHE);
    return entry;
}

export function getCachedLabelEntry(obj, weight = 600, breakable = false) {
    const slot = breakable
        ? weight >= 600
            ? "_pt6b"
            : "_pt5b"
        : weight >= 700
          ? "_pt7"
          : weight >= 600
            ? "_pt6"
            : "_pt5";
    const cur = obj[slot];
    if (cur && cur.epoch === textLayoutEpoch && cur.rawText === obj.label) return cur;
    return (obj[slot] = prepareLabelEntry(obj.label, weight, "ui", breakable));
}

function resolvePreparedEntry(textOrEntry, weight, family, breakable) {
    if (
        textOrEntry &&
        typeof textOrEntry === "object" &&
        textOrEntry.epoch === textLayoutEpoch &&
        textOrEntry.weight === weight &&
        textOrEntry.family === family &&
        textOrEntry.breakable === breakable
    ) {
        return textOrEntry;
    }
    const raw = textOrEntry && typeof textOrEntry === "object" ? textOrEntry.rawText : String(textOrEntry ?? "");
    return prepareLabelEntry(raw, weight, family, breakable);
}

function getEllipsisRefWidth(weight, family) {
    const key = `${family}:${weight}`;
    let w = ellipsisWidthCache.get(key);
    if (w !== undefined) return w;
    w = prepareLabelEntry("…", weight, family, false).naturalW;
    ellipsisWidthCache.set(key, w);
    return w;
}

function stripZeroWidthBreaks(s) {
    return s.includes("\u200B") ? s.replace(/\u200B/g, "") : s;
}

/**
 * Fast O(1) text width measurement using Pretext's prepared natural width scaled from canonical 16px.
 */
export function measureTextWidthFast(textOrEntry, fontSize, weight = 600, family = "ui") {
    if (!textOrEntry) return 0;
    const entry = resolvePreparedEntry(textOrEntry, weight, family, false);
    return entry.naturalW * (fontSize / REF_FONT_PX);
}

function clampSingleLineFallback(entry, maxRefW, ellW) {
    const { text, widths } = entry;
    const budget = Math.max(0, maxRefW - ellW);
    let acc = 0,
        cut = 0;
    for (let i = 0; i < text.length; i++) {
        if (acc + widths[i] > budget && cut > 0) break;
        acc += widths[i];
        cut = i + 1;
    }
    const clean = stripZeroWidthBreaks(text.slice(0, Math.max(1, cut))).trimEnd();
    return { text: `${clean}…`, widthRef: acc + ellW };
}

function layoutFallbackLines(entry, maxRefW, maxLines, ellW) {
    const { text, widths } = entry;
    const lines = [];
    let start = 0,
        maxLineW = 0,
        truncated = false;
    while (start < text.length && lines.length < maxLines) {
        const isLast = lines.length === maxLines - 1;
        let acc = 0,
            lastBreak = -1,
            lastBreakW = 0,
            i = start;
        for (; i < text.length; i++) {
            const ch = text[i];
            if (ch === "\u200B" || ch === " ") {
                lastBreak = i + 1;
                lastBreakW = acc;
            }
            if (acc + widths[i] > maxRefW && i > start) break;
            acc += widths[i];
        }
        if (i >= text.length) {
            const seg = stripZeroWidthBreaks(text.slice(start)).trim();
            if (seg) {
                lines.push(seg);
                if (acc > maxLineW) maxLineW = acc;
            }
            start = text.length;
            break;
        }
        if (isLast) {
            const budget = Math.max(0, maxRefW - ellW);
            let cAcc = 0,
                cut = start;
            for (let j = start; j < text.length; j++) {
                if (cAcc + widths[j] > budget && cut > start) break;
                cAcc += widths[j];
                cut = j + 1;
            }
            const seg = stripZeroWidthBreaks(text.slice(start, Math.max(start + 1, cut))).trimEnd();
            lines.push(`${seg}…`);
            if (cAcc + ellW > maxLineW) maxLineW = cAcc + ellW;
            truncated = true;
            break;
        }
        const split = lastBreak > start ? lastBreak : i;
        const segW = lastBreak > start ? lastBreakW : acc;
        const seg = stripZeroWidthBreaks(text.slice(start, split)).trim();
        if (seg) {
            lines.push(seg);
            if (segW > maxLineW) maxLineW = segW;
        }
        start = split;
    }
    return { lines, maxLineW, truncated };
}

function layoutPretextLines(entry, maxRefW, maxLines, ellW) {
    const prepared = entry.prepared;
    const lines = [];
    let cursor = { segmentIndex: 0, graphemeIndex: 0 };
    let maxLineW = 0,
        truncated = false;
    for (let lineIdx = 0; lineIdx < maxLines; lineIdx++) {
        const isLast = lineIdx === maxLines - 1;
        const range = pretextLayoutNextLineRange(prepared, maxRefW, cursor);
        if (!range) break;
        const nextRange = isLast ? pretextLayoutNextLineRange(prepared, maxRefW, range.end) : null;
        if (isLast && nextRange !== null) {
            const clamped = pretextLayoutNextLine(prepared, Math.max(1, maxRefW - ellW), cursor);
            const raw = clamped
                ? stripZeroWidthBreaks(clamped.text).trimEnd()
                : stripZeroWidthBreaks(pretextMaterializeLineRange(prepared, range).text).slice(0, 1);
            const w = (clamped ? clamped.width : range.width) + ellW;
            lines.push(`${raw}…`);
            if (w > maxLineW) maxLineW = w;
            truncated = true;
            break;
        }
        const mat = pretextMaterializeLineRange(prepared, range);
        lines.push(stripZeroWidthBreaks(mat.text).trimEnd());
        if (mat.width > maxLineW) maxLineW = mat.width;
        cursor = range.end;
    }
    return { lines, maxLineW, truncated };
}

/**
 * Lay out `text` into 1..maxLines lines fitting `maxWidth` at `fontSize`, using Pretext's
 * prepared segment/grapheme widths with zero DOM reflow and zero per-frame Canvas measureText.
 */
export function fitTextLinesPretext(textOrEntry, maxWidth, fontSize, weight = 600, maxLines = 1, family = "ui") {
    if (!textOrEntry) return { lines: [], width: 0, truncated: false, fontSize };
    const breakable = maxLines > 1;
    const entry = resolvePreparedEntry(textOrEntry, weight, family, breakable);
    const str = entry.rawText;
    if (!str) return { lines: [], width: 0, truncated: false, fontSize };
    const scale = fontSize / REF_FONT_PX;
    const maxRefW = Math.max(8, maxWidth / Math.max(0.05, scale));
    if (entry.naturalW <= maxRefW + 0.5) {
        return { lines: [str], width: entry.naturalW * scale, truncated: false, fontSize };
    }
    const wBucket = Math.round(maxRefW * 0.5);
    const cacheKey = `${family}:${weight}:${maxLines}:${wBucket}:${str}`;
    const cached = lruGet(fitCache, cacheKey);
    if (cached) return { lines: cached.lines, width: cached.maxLineW * scale, truncated: cached.truncated, fontSize };

    const ellW = getEllipsisRefWidth(weight, family);
    let res;
    if (entry.mode === "pretext") {
        res = layoutPretextLines(entry, maxRefW, maxLines, ellW);
    } else if (maxLines <= 1) {
        const c = clampSingleLineFallback(entry, maxRefW, ellW);
        res = { lines: [c.text], maxLineW: c.widthRef, truncated: true };
    } else {
        res = layoutFallbackLines(entry, maxRefW, maxLines, ellW);
    }
    lruSet(fitCache, cacheKey, res, MAX_FIT_CACHE);
    return { lines: res.lines, width: res.maxLineW * scale, truncated: res.truncated, fontSize };
}

export function fitSingleLinePretext(textOrEntry, maxWidth, fontSize, weight = 600, family = "ui") {
    const fit = fitTextLinesPretext(textOrEntry, maxWidth, fontSize, weight, 1, family);
    return { text: fit.lines[0] ?? "", tw: fit.width, truncated: fit.truncated };
}

/**
 * Adaptive Pretext fitter: tries descending font sizes and 1..maxLines within (maxWidth, maxHeight)
 * to preserve full text without truncation or culling, with zero DOM reflows.
 */
export function fitAdaptiveTextPretext(
    textOrEntry,
    maxWidth,
    maxHeight,
    fontSizes,
    maxLines = 2,
    weight = 600,
    family = "ui",
    lineHeightFactor = 1.16,
) {
    let best = null;
    for (let i = 0; i < fontSizes.length; i++) {
        const fs = fontSizes[i];
        const availLines = Math.max(
            1,
            Math.min(maxLines, Math.floor((maxHeight + 1) / Math.max(1, fs * lineHeightFactor))),
        );
        const fit = fitTextLinesPretext(textOrEntry, maxWidth, fs, weight, availLines, family);
        best = fit;
        if (!fit.truncated) return fit;
    }
    return best ?? { lines: [], width: 0, truncated: false, fontSize: fontSizes[fontSizes.length - 1] ?? 10 };
}
