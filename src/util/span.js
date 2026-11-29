import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { tryRealpath } from "./fs.js";
import { readSourceFile } from "./source.js";

export const MAX_SOURCE_READ_BYTES = 10 * 1024 * 1024;

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const LINE_PREFIX_RE = /^L?(\d+):/;
export const fmtLine = (n, text) => `${n}: ${text}`;
export const hasInlinedLine = (code, ln) => new RegExp(`(?:^|\\n)L?${ln}:`).test(String(code ?? ""));

/** Parse a graph node's `startLine`/`endLine` or `L<start>-L<end>` span into `{ start, end }`. */
export function parseNodeSpan(node) {
    const start = Number(node?.startLine);
    const end = Number(node?.endLine);
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 1 && end >= start) {
        return { start, end };
    }
    const m = /^L?(\d+)(?:-L?(\d+))?$/.exec(String(node?.span ?? ""));
    if (!m)
        return null;
    const s = Number(m[1]);
    const e = m[2] ? Number(m[2]) : s;
    return s >= 1 && e >= s ? { start: s, end: e } : null;
}

/** Trim and strip matching outer quotes (parsing JSON string escapes for double quotes). */
export function unquoteArg(val, emptyFallback = "") {
    if (typeof val !== "string")
        return emptyFallback;
    const trimmed = val.trim();
    if (!trimmed)
        return emptyFallback;
    if (trimmed.length >= 2) {
        const q = trimmed[0];
        if ((q === '"' || q === "'") && trimmed[trimmed.length - 1] === q) {
            if (q === '"') {
                try {
                    const parsed = JSON.parse(trimmed);
                    if (typeof parsed === "string")
                        return parsed;
                }
                catch {
                    /* fall through */
                }
            }
            return trimmed.slice(1, -1);
        }
    }
    return trimmed;
}

/** `L12-L34` → `{ start: 12, end: 34 }`. */
export function spanRange(span) {
    if (!span)
        return null;
    const m = /^L(\d+)(?:-L(\d+))?$/.exec(span);
    if (!m)
        return null;
    const start = Number(m[1]);
    return { start, end: m[2] === undefined ? start : Number(m[2]) };
}

/** Fast start-line extraction for `L<start>-L<end>` spans (returns `fallback` on miss). */
export function spanStart(span, fallback = 0) {
    if (!span || span[0] !== "L")
        return fallback;
    const n = parseInt(span.slice(1), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Parse `<path>:L<start>-L<end>` pointer into `{ path, start, end }`. */
export function parseSpan(pointer) {
    const m = /^(.*):L(\d+)-L(\d+)$/.exec(pointer);
    if (!m)
        return null;
    return { path: m[1], start: Number(m[2]), end: Number(m[3]) };
}

export const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A symbol name, matched as a whole word — `export` must not hit `exportViz`. */
export const wordRe = (name) => new RegExp(`\\b${escapeRegExp(name)}\\b`);

/** Build word-boundary regex needles for a symbol name and its bare suffix (`Class.method` -> `method`). */
export function needlesForName(name) {
    if (!name)
        return [];
    const out = [wordRe(name)];
    const sep = Math.max(name.lastIndexOf("."), name.lastIndexOf(":"), name.lastIndexOf("#"));
    if (sep >= 0 && sep + 1 < name.length) {
        const bare = name.slice(sep + 1);
        if (bare.length >= 2)
            out.push(wordRe(bare));
    }
    return out;
}

/**
 * The first line inside a span that mentions one of `needles`, with its 1-based line number.
 */
export function referenceLine(path, span, needles, read) {
    const range = spanRange(span);
    const lines = read(path);
    if (!range || !lines)
        return null;
    const end = Math.min(lines.length, range.end);
    for (let idx = Math.max(0, range.start - 1); idx < end; idx++) {
        const text = lines[idx];
        if (needles.some((re) => re.test(text)))
            return { n: idx + 1, text };
    }
    return null;
}

const HEADER_CONTEXT_RE = /\.(?:command|on|connect|handle)\s*\(|:(?:Connect|Once)\s*\(|^\s*(?:export\s+|local\s+|async\s+|pub\s+)*(?:function|fn|def)\b|^\s*[A-Za-z_$][\w$.]*\s*=\s*(?:async\s+)?function\b|^\s*name\s*=\s*["'][^"']+["']/;

/**
 * Up to `maxMatches` lines inside `span` mentioning one of `needles`, skipping
 * any line ranges in `excludeRanges` (e.g. a target symbol's own definition span
 * or nested named caller spans when quoting a file-level caller).
 */
function collectSpanLineHits(lines, start, end, needles, isExcluded, maxMatches) {
    const matched = [];
    const importMatches = [];
    for (let lineNo = start; lineNo <= end; lineNo++) {
        if (isExcluded(lineNo)) continue;
        const text = lines[lineNo - 1];
        if (!needles.some((re) => re.test(text))) continue;
        if (/^\s*import\b.*\bfrom\b/.test(text)) {
            importMatches.push({ n: lineNo, text });
            continue;
        }
        matched.push({ n: lineNo, text });
        if (matched.length >= maxMatches) break;
    }
    if (matched.length === 0 && importMatches.length > 0) matched.push(...importMatches.slice(0, maxMatches));
    return matched;
}

function findEnclosingMatchHeader(lines, m, start, winStart, allowAboveSpan, isExcluded) {
    const searchTop = allowAboveSpan ? Math.max(1, m.n - 110) : Math.max(start, m.n - 75);
    const startIndent = (lines[start - 1] ?? "").match(/^\s*/)?.[0]?.length ?? 0;
    for (let k = winStart - 1; k >= searchTop; k--) {
        if (isExcluded(k)) break;
        const candidate = lines[k - 1];
        const isAboveMatch = k < start && (candidate.match(/^\s*/)?.[0]?.length ?? 0) <= startIndent && /^\s*name\s*=\s*["'][^"']+["']/.test(candidate);
        const isHeaderMatch = k >= start && !(k === start && /^\s*run\s*=\s*function\b/.test(candidate)) && HEADER_CONTEXT_RE.test(candidate);
        if (isAboveMatch || isHeaderMatch) return { n: k, text: candidate };
    }
    return null;
}

function attachMatchHeaderContext(lines, m, start, end, contextRadius, allowAboveSpan, isExcluded) {
    const winStart = Math.max(start, m.n - Math.max(0, contextRadius));
    const winEnd = Math.min(end, m.n + Math.max(0, contextRadius));
    const windowLines = [];
    const headerLine = findEnclosingMatchHeader(lines, m, start, winStart, allowAboveSpan, isExcluded);
    if (headerLine) {
        windowLines.push(headerLine);
        if (headerLine.n + 1 < winStart) windowLines.push({ n: 0, text: `… (lines L${headerLine.n + 1}-L${winStart - 1} omitted)` });
    }
    if (contextRadius > 0 || windowLines.length > 0) {
        for (let k = winStart; k <= winEnd; k++) {
            if (k === m.n || !isExcluded(k)) windowLines.push({ n: k, text: lines[k - 1] });
        }
        return { ...m, ...(headerLine ? { header: headerLine } : {}), window: windowLines };
    }
    return headerLine ? { ...m, header: headerLine } : m;
}

export function referenceLines(path, span, needles, read, opts = {}) {
    const range = spanRange(span);
    const lines = read(path);
    if (!range || !lines || !needles?.length) return [];
    const maxMatches = opts.maxMatches ?? 6;
    const excludeRanges = opts.excludeRanges ?? [];
    const contextRadius = opts.contextLines ?? 0;
    const isExcluded = (lineNo) => excludeRanges.some((r) => lineNo >= r.start && lineNo <= r.end);
    const end = Math.min(lines.length, range.end);
    const start = Math.max(1, range.start);
    const matched = collectSpanLineHits(lines, start, end, needles, isExcluded, maxMatches);
    if ((contextRadius <= 0 && !opts.includeHeaderContext) || matched.length === 0) return matched;
    return matched.map((m) => attachMatchHeaderContext(lines, m, start, end, contextRadius, opts.allowAboveSpan, isExcluded));
}

const SENSITIVE_BASENAME_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)$|\.(?:pem|key|p12|pfx)$/i;

/** True when a repo-relative path contains a dot-prefixed segment (`.git`, `.env`, `.aws`) or private key file. */
export function isSensitiveOrDotPath(relPath) {
    const raw = String(relPath ?? "").replace(/^\.\//, "");
    if (!raw || raw.startsWith("."))
        return true;
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0)
        return true;
    if (parts.some((seg) => seg.startsWith(".")))
        return true;
    return SENSITIVE_BASENAME_RE.test(parts[parts.length - 1]);
}

/**
 * Resolve and validate a repo-relative path against `absRoot` and `realRoot`,
 * rejecting path traversal, symlink escapes, sensitive/dot paths, non-regular files,
 * and files exceeding `maxBytes`.
 */
export function resolveSafeRepoFile(absRoot, realRoot, relPath, opts = {}) {
    if (!absRoot || !realRoot || typeof relPath !== "string" || !relPath)
        return null;
    try {
        const absFile = resolve(absRoot, relPath);
        const rel = relative(absRoot, absFile);
        if (!rel || rel.startsWith("..") || isAbsolute(rel) || (!opts.allowDot && isSensitiveOrDotPath(rel)))
            return null;
        if (opts.noSymlinks && lstatSync(absFile).isSymbolicLink())
            return null;
        const realFile = realpathSync(absFile);
        const realRel = relative(realRoot, realFile);
        if (!realRel || realRel.startsWith("..") || isAbsolute(realRel) || (!opts.allowDot && isSensitiveOrDotPath(realRel)))
            return null;
        const st = statSync(realFile);
        const maxBytes = opts.maxBytes ?? MAX_SOURCE_READ_BYTES;
        if (!st.isFile() || (maxBytes > 0 && st.size > maxBytes))
            return null;
        return { absFile, realFile, rel, realRel, stat: st };
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err && /^(?:ENOENT|EISDIR|ENOTDIR|EACCES|EPERM|EINVAL|ELOOP|ENAMETOOLONG)$/.test(String(err.code)))
            return null;
        throw err;
    }
}

/** Read each file once via `readSourceFile` (UTF-8 / UTF-16LE aware), returning split lines or null. */
export function fileReader(root, opts = {}) {
    const cache = new Map();
    const absRoot = root !== undefined ? resolve(root) : null;
    const realRoot = absRoot ? tryRealpath(absRoot) : null;
    return (path) => {
        if (!absRoot || !realRoot || typeof path !== "string" || !path)
            return null;
        const hit = cache.get(path);
        if (hit !== undefined)
            return hit;
        let lines = null;
        try {
            const safe = resolveSafeRepoFile(absRoot, realRoot, path, opts);
            if (!safe) {
                cache.set(path, null);
                return null;
            }
            const raw = readSourceFile(safe.realFile);
            if (raw !== null) {
                lines = raw.split(/\r?\n/);
                if (lines.length > 1 && lines[lines.length - 1] === "")
                    lines.pop();
            }
            else {
                lines = null;
            }
        }
        catch {
            lines = null;
        }
        cache.set(path, lines);
        return lines;
    };
}
