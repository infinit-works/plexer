import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { isWithinRoot, tryRealpath, tryStatSync } from "./fs.js";
import { ENV_TEMPLATE_BASENAME_RE, isSensitivePath } from "./paths.js";
import { readSourceFile } from "./source.js";

export { isSensitivePath };

export const MAX_SOURCE_READ_BYTES = 10 * 1024 * 1024;
export const AGY_READ_MAX_LINES = 800;
export const AGY_READ_MAX_BYTES = 46080;

const MAX_SEEN_FILES = 60;
const MAX_INTERVALS_PER_FILE = 16;

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const LINE_PREFIX_RE = /^L?(\d+)(?:#[0-9a-f]{2})?:/;
export const fmtLine = (n, text) => `${n}: ${text}`;
export function lineAnchorHash(text) {
    let h = 0x811c9dc5;
    const s = String(text ?? "");
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ((h ^ (h >>> 16)) & 0xff).toString(16).padStart(2, "0");
}
export const fmtHashedLine = (n, text) => `${n}#${lineAnchorHash(text)}: ${text}`;
export const hasInlinedLine = (code, ln) => new RegExp(`(?:^|\\n)L?${escapeRegExp(String(ln))}(?:#[0-9a-f]{2})?:`).test(String(code ?? ""));
export const normalizeRelFile = (p) => (p && typeof p === "string" ? p.replace(/\\/g, "/").replace(/^\.\//, "") : "");
export const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const wordRe = (name) => new RegExp(`\\b${escapeRegExp(name)}\\b`);
export const hasFullFlag = (argv) => Array.isArray(argv) && argv.some((tok) => tok === "--full" || tok === "--raw");
export const preserveFullFlag = (origArgv, nextArgv) => (Array.isArray(nextArgv) && hasFullFlag(origArgv) && !hasFullFlag(nextArgv) ? [...nextArgv, "--full"] : nextArgv);
export const isOutsideRelativePath = (rel) => !rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);

export function spanRange(span) {
    if (!span || typeof span !== "string") return null;
    const m = /^L?(\d+)(?:-L?(\d+))?$/.exec(span.trim());
    if (!m) return null;
    const s = Number(m[1]), e = m[2] === undefined ? s : Number(m[2]);
    return Number.isFinite(s) && Number.isFinite(e) && s >= 1 ? { start: Math.min(s, e), end: Math.max(s, e) } : null;
}

export function computeLineStarts(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    return starts;
}

export function offsetToLine(lineStarts, offset) {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= offset) lo = mid;
        else hi = mid - 1;
    }
    return lo + 1;
}

export function parseNodeSpan(node) {
    const start = Number(node?.startLine), end = Number(node?.endLine);
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 1 && end >= start) return { start, end };
    const r = spanRange(node?.span);
    return r && r.end >= r.start ? r : null;
}

export function spanStart(span, fallback = 0) {
    if (!span || typeof span !== "string") return fallback;
    const n = parseInt(span[0] === "L" ? span.slice(1) : span, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function unquoteArg(val, emptyFallback = "") {
    if (typeof val !== "string") return emptyFallback;
    const t = val.trim();
    if (!t) return emptyFallback;
    if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) {
        if (t[0] === '"') {
            try { const p = JSON.parse(t); if (typeof p === "string") return p; } catch { /* fall through */ }
        }
        return t.slice(1, -1);
    }
    return t;
}

export function parseSpan(pointer) {
    if (!pointer || typeof pointer !== "string") return null;
    const m = /^(.+?):L?(\d+)-L?(\d+)$/.exec(pointer);
    if (!m) return null;
    const s = Number(m[2]), e = Number(m[3]);
    return Number.isFinite(s) && Number.isFinite(e) && s >= 1 ? { path: m[1], start: Math.min(s, e), end: Math.max(s, e) } : null;
}

export function parsePointerSpan(ptr) {
    if (!ptr || typeof ptr !== "string") return null;
    const m = /^(.+?):L?(\d+)(?:-L?(\d+))?$/.exec(ptr.split(",")[0].trim());
    if (!m) return null;
    const file = normalizeRelFile(m[1]), s = Number(m[2]), e = m[3] ? Number(m[3]) : s;
    return file && Number.isFinite(s) && Number.isFinite(e) && s >= 1 ? { file, start: Math.min(s, e), end: Math.max(s, e) } : null;
}

export function parseSpanSpec(spec) {
    const trimmed = unquoteArg(String(spec ?? ""));
    if (!trimmed) return null;
    const mRange = /^(.+?):L?(\d+)(?:-L?(\d+))?$/.exec(trimmed);
    if (mRange?.[1]) {
        const file = normalizeRelFile(mRange[1]), s = Math.max(1, Number(mRange[2])), e = mRange[3] !== undefined ? Math.max(1, Number(mRange[3])) : s;
        return file ? { raw: trimmed, file, start: Math.min(s, e), end: Math.max(s, e), hasExplicitRange: true, symbol: null } : null;
    }
    const mSym = /^(.+?):([A-Za-z_$][A-Za-z0-9_$.:#]*)$/.exec(trimmed);
    const file = normalizeRelFile(mSym?.[1] ?? trimmed);
    return file ? { raw: trimmed, file, start: null, end: null, hasExplicitRange: false, symbol: mSym?.[2] ?? null } : null;
}

export function needlesForName(name) {
    if (!name) return [];
    const out = [wordRe(name)];
    const sep = Math.max(name.lastIndexOf("."), name.lastIndexOf(":"), name.lastIndexOf("#"));
    if (sep >= 0 && sep + 1 < name.length && name.length - sep - 1 >= 2) out.push(wordRe(name.slice(sep + 1)));
    return out;
}

export function referenceLine(path, span, needles, read) {
    const range = spanRange(span), lines = read(path);
    if (!range || !lines) return null;
    const end = Math.min(lines.length, range.end);
    for (let idx = Math.max(0, range.start - 1); idx < end; idx++) {
        if (needles.some((re) => re.test(lines[idx]))) return { n: idx + 1, text: lines[idx] };
    }
    return null;
}

const HEADER_CONTEXT_RE = /\.(?:command|on|connect|handle)\s*\(|^\s*(?:export\s+|local\s+|async\s+|pub\s+)*(?:function|fn|def)\b|^\s*[A-Za-z_$][\w$.]*\s*=\s*(?:async\s+)?function\b/;
const ROBLOX_HEADER_CONTEXT_RE = /:(?:Connect|Once)\s*\(|^\s*name\s*=\s*["'][^"']+["']/;

export function referenceLines(path, span, needles, read, opts = {}) {
    const range = spanRange(span), lines = read(path);
    if (!range || !lines || !needles?.length) return [];
    const maxMatches = opts.maxMatches ?? 6;
    const excludeRanges = opts.excludeRanges ?? [];
    const contextRadius = opts.contextLines ?? 0;
    const isExcluded = (ln) => excludeRanges.some((r) => ln >= r.start && ln <= r.end);
    const start = Math.max(1, range.start), end = Math.min(lines.length, range.end);
    const matched = [], imports = [];
    for (let ln = start; ln <= end; ln++) {
        if (isExcluded(ln)) continue;
        const text = lines[ln - 1];
        if (!needles.some((re) => re.test(text))) continue;
        if (/^\s*import\b.*\bfrom\b/.test(text)) { imports.push({ n: ln, text }); continue; }
        matched.push({ n: ln, text });
        if (matched.length >= maxMatches) break;
    }
    if (matched.length === 0 && imports.length > 0) matched.push(...imports.slice(0, maxMatches));
    if ((contextRadius <= 0 && !opts.includeHeaderContext) || matched.length === 0) return matched;
    const startIndent = (lines[start - 1] ?? "").match(/^\s*/)?.[0]?.length ?? 0;
    return matched.map((m) => {
        const winStart = Math.max(start, m.n - Math.max(0, contextRadius));
        const winEnd = Math.min(end, m.n + Math.max(0, contextRadius));
        const searchTop = opts.allowAboveSpan ? Math.max(1, m.n - 110) : Math.max(start, m.n - 75);
        let headerLine = null;
        const useRoblox = Boolean(opts.adapters?.roblox);
        for (let k = winStart - 1; k >= searchTop; k--) {
            if (isExcluded(k)) break;
            const c = lines[k - 1];
            const above = useRoblox && k < start && (c.match(/^\s*/)?.[0]?.length ?? 0) <= startIndent && /^\s*name\s*=\s*["'][^"']+["']/.test(c);
            const inSpan = k >= start
                && !(useRoblox && k === start && /^\s*run\s*=\s*function\b/.test(c))
                && (HEADER_CONTEXT_RE.test(c) || (useRoblox && ROBLOX_HEADER_CONTEXT_RE.test(c)));
            if (above || inSpan) { headerLine = { n: k, text: c }; break; }
        }
        const windowLines = [];
        if (headerLine) {
            windowLines.push(headerLine);
            if (headerLine.n + 1 < winStart) windowLines.push({ n: 0, text: `… (lines L${headerLine.n + 1}-L${winStart - 1} omitted)` });
        }
        if (contextRadius > 0 || windowLines.length > 0) {
            for (let k = winStart; k <= winEnd; k++) if (k === m.n || !isExcluded(k)) windowLines.push({ n: k, text: lines[k - 1] });
            return { ...m, ...(headerLine ? { header: headerLine } : {}), window: windowLines };
        }
        return headerLine ? { ...m, header: headerLine } : m;
    });
}

const ALLOWED_DOT_DIRS = new Set([".github", ".gitlab", ".circleci", ".husky", ".vscode"]);
const ALLOWED_DOT_FILES = new Set([".luaurc", ".editorconfig", ".gitignore", ".ignore", ".nvmrc", ".node-version", ".python-version", ".tool-versions", ".swcrc"]);
const ALLOWED_DOT_FILE_PREFIX_RE = /^\.(?:eslintrc|prettierrc|stylelintrc|babelrc)/i;

export function isHiddenDotPath(relPosix) {
    const parts = String(relPosix ?? "").replace(/^\.\//, "").split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) return true;
    for (let i = 0; i < parts.length; i++) {
        if (!parts[i].startsWith(".")) continue;
        const lower = parts[i].toLowerCase();
        if (ALLOWED_DOT_DIRS.has(lower)) continue;
        if (i === parts.length - 1 && (ALLOWED_DOT_FILES.has(lower) || ALLOWED_DOT_FILE_PREFIX_RE.test(lower) || ENV_TEMPLATE_BASENAME_RE.test(lower))) continue;
        return true;
    }
    return false;
}

export const isSensitiveOrDotPath = (relPath) => isSensitivePath(relPath) || isHiddenDotPath(relPath);

export function resolveSafeRepoFile(absRoot, realRoot, relPath, opts = {}) {
    if (!absRoot || !realRoot || typeof relPath !== "string" || !relPath) return null;
    try {
        const absFile = resolve(absRoot, relPath);
        const rel = relative(absRoot, absFile);
        if (isOutsideRelativePath(rel) || isSensitivePath(rel) || (!opts.allowDot && isHiddenDotPath(rel))) return null;
        if (opts.noSymlinks && lstatSync(absFile).isSymbolicLink()) return null;
        const realFile = realpathSync(absFile);
        const realRel = relative(realRoot, realFile);
        if (isOutsideRelativePath(realRel) || isSensitivePath(realRel) || (!opts.allowDot && isHiddenDotPath(realRel))) return null;
        const st = statSync(realFile);
        const maxBytes = opts.maxBytes ?? MAX_SOURCE_READ_BYTES;
        return st.isFile() && !(maxBytes > 0 && st.size > maxBytes) ? { absFile, realFile, rel, realRel, stat: st } : null;
    } catch (err) {
        if (err && typeof err === "object" && "code" in err && /^(?:ENOENT|EISDIR|ENOTDIR|EACCES|EPERM|EINVAL|ELOOP|ENAMETOOLONG)$/.test(String(err.code))) return null;
        throw err;
    }
}

function readVerifiedLines({ realFile, stat }, shared, limit = 256) {
    const version = shared && fileVersion(stat);
    const cached = shared?.get(realFile);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.version === version) {
        shared.delete(realFile);
        shared.set(realFile, cached);
        return cached.lines;
    }
    const raw = readSourceFile(realFile, stat);
    if (raw === null) return null;
    const lines = raw.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    if (shared && limit > 0) {
        if (shared.size >= limit && !cached) shared.delete(shared.keys().next().value);
        shared.delete(realFile);
        shared.set(realFile, { mtimeMs: stat.mtimeMs, version, lines });
    }
    return lines;
}

export function fileReader(root, opts = {}) {
    const cache = new Map();
    const shared = process.env.PLEXER_NO_CACHE === "1" ? null : opts.lineCache;
    const absRoot = root !== undefined ? resolve(root) : null;
    const realRoot = absRoot ? tryRealpath(absRoot) : null;
    return (path) => {
        if (!absRoot || !realRoot || typeof path !== "string" || !path) return null;
        const hit = cache.get(path);
        if (hit !== undefined) return hit;
        let lines = null;
        try {
            const safe = resolveSafeRepoFile(absRoot, realRoot, path, opts);
            if (safe) lines = readVerifiedLines(safe, shared, opts.maxCachedFiles);
        } catch { lines = null; }
        cache.set(path, lines);
        return lines;
    };
}

export function isSpanCovered(seenSpans, relFile, startLine, endLine, threshold = 0.85) {
    const intervals = seenSpans?.[normalizeRelFile(relFile)];
    if (!Array.isArray(intervals) || intervals.length === 0) return false;
    const s = Math.max(1, Math.floor(Number(startLine) || 0));
    const e = Math.max(s, Math.floor(Number(endLine) || 0));
    let covered = 0;
    for (const [is, ie] of intervals) {
        if (ie < s) continue;
        if (is > e) break;
        covered += Math.min(e, ie) - Math.max(s, is) + 1;
    }
    return covered / (e - s + 1) >= threshold;
}

export { agySessionPath as sessionStatePath, readAgySession as readSessionState, writeAgySession as writeSessionState } from "./session.js";

export function computeBoundedLinesEndLine(lines, startLine = 1, maxRequestedEnd = Infinity, arrayStartsAtStartLine = false) {
    if (!Array.isArray(lines) || lines.length === 0) return Math.max(1, startLine);
    const reqCap = Number.isFinite(maxRequestedEnd) && maxRequestedEnd >= startLine
        ? Math.min(maxRequestedEnd, startLine + AGY_READ_MAX_LINES - 1)
        : startLine + AGY_READ_MAX_LINES - 1;
    const maxCount = Math.min(arrayStartsAtStartLine ? lines.length : lines.length - (startLine - 1), reqCap - startLine + 1);
    const baseIdx = arrayStartsAtStartLine ? 0 : Math.max(0, startLine - 1);
    let bytes = 0, end = startLine - 1;
    for (let i = 0; i < maxCount; i++) {
        const lineNum = startLine + i;
        // Antigravity formats each read_file line as `${lineNum}: ${line}\n` before applying the 46080-byte cap.
        const lb = String(lineNum).length + 2 + Buffer.byteLength(lines[baseIdx + i], "utf8") + 1;
        if (end >= startLine && bytes + lb > AGY_READ_MAX_BYTES) break;
        bytes += lb;
        end = lineNum;
    }
    return Math.max(startLine, end);
}

export function mergeSpan(seenSpans, relFile, startLine, endLine) {
    const file = normalizeRelFile(relFile);
    const s = Math.max(1, Math.floor(Number(startLine) || 0));
    const e = Math.max(s, Math.floor(Number(endLine) || 0));
    if (!file || !seenSpans || typeof seenSpans !== "object") return false;
    const prevList = Array.isArray(seenSpans[file]) ? seenSpans[file] : null;
    const existing = prevList ? prevList.map((p) => (Array.isArray(p) ? [p[0], p[1]] : p)) : [];
    if (file in seenSpans) delete seenSpans[file];
    existing.push([s, e]);
    existing.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const [cs, ce] of existing) {
        const prev = merged[merged.length - 1];
        if (prev && cs <= prev[1] + 1) { if (ce > prev[1]) prev[1] = ce; }
        else merged.push([cs, ce]);
    }
    while (merged.length > MAX_INTERVALS_PER_FILE) merged.shift();
    const changed = !prevList || prevList.length !== merged.length
        || prevList.some((p, i) => !Array.isArray(p) || p[0] !== merged[i][0] || p[1] !== merged[i][1]);
    seenSpans[file] = merged;
    const keys = Object.keys(seenSpans);
    for (let i = 0; i < keys.length - MAX_SEEN_FILES; i++) delete seenSpans[keys[i]];
    return changed;
}

const SECTION_HDR_RES = [
    /^\/\/ (?:same-file (?:helper|caller)|cross-file (?:callee|caller)|exported type): .+ \(([^():]+):L?\d+/,
    /^\/\/ module (?:context|return) \(([^():]+)(?::L?\d+[^)]*)?\):/,
    /^\/\/ (?:caller|delegator|constructor) in ([^:]+):L?\d+/,
];
const RETRIEVAL_HIT_HDR_RE = /^\s*\d+\.\s+(?:.+?:\s+)?((?:[A-Za-z]:[\\/])?[^:\r\n]+):L\d+(?:-L?\d+)?(?:\s|,|$)/;

export function extractInlinedSpansByFile(code, primaryFile = "") {
    if (!code || typeof code !== "string") return [];
    let currentFile = normalizeRelFile(primaryFile), activeRun = null;
    const runs = [];
    const flush = () => { if (activeRun?.file) runs.push(activeRun); activeRun = null; };
    for (const line of code.split(/\r?\n/)) {
        let hdrFile = null;
        for (const re of SECTION_HDR_RES) { const m = re.exec(line); if (m?.[1]) { hdrFile = normalizeRelFile(m[1]); break; } }
        if (hdrFile) { flush(); currentFile = hdrFile; continue; }
        const lm = LINE_PREFIX_RE.exec(line);
        if (lm) {
            const ln = Number(lm[1]);
            if (activeRun && activeRun.file === currentFile && ln >= activeRun.start && ln <= activeRun.end + 1) {
                if (ln > activeRun.end) activeRun.end = ln;
            } else {
                flush();
                if (currentFile) activeRun = { file: currentFile, start: ln, end: ln };
            }
        } else {
            flush();
        }
    }
    flush();
    return runs;
}

const prefixSpanKey = (file, relPrefix = "") => (!relPrefix || file.startsWith(relPrefix) ? file : `${relPrefix}${file}`);

export function recordRetrievalSpans(seenSpans, askResult, relPrefix = "") {
    if (!seenSpans || !Array.isArray(askResult?.hits)) return false;
    let changed = false;
    for (const h of askResult.hits) {
        if (!h?.code) continue;
        const parsed = parsePointerSpan(h.pointer);
        const runs = extractInlinedSpansByFile(h.code, parsed?.file || "");
        if (runs.length > 0) {
            for (const r of runs) if (mergeSpan(seenSpans, prefixSpanKey(r.file, relPrefix), r.start, r.end)) changed = true;
        } else if (parsed) {
            if (mergeSpan(seenSpans, prefixSpanKey(parsed.file, relPrefix), parsed.start, parsed.end)) changed = true;
        }
    }
    return changed;
}

export function recordEmittedRetrievalTextSpans(seenSpans, renderedText, relPrefix = "", displayedFiles = null) {
    if (!seenSpans || !renderedText || typeof renderedText !== "string") return [];
    const touched = new Set();
    let currentHitFile = "", fenceChar = null, fenceLen = 0, codeBuf = [];
    const flushFence = () => {
        if (currentHitFile && codeBuf.length > 0) {
            for (const r of extractInlinedSpansByFile(codeBuf.join("\n"), currentHitFile)) {
                const k = prefixSpanKey(r.file, relPrefix);
                mergeSpan(seenSpans, k, r.start, r.end);
                touched.add(k);
            }
        }
        codeBuf = [];
    };
    for (const line of renderedText.split(/\r?\n/)) {
        const hitMatch = !fenceChar ? RETRIEVAL_HIT_HDR_RE.exec(line) : null;
        if (hitMatch?.[1]) {
            currentHitFile = normalizeRelFile(hitMatch[1]);
            displayedFiles?.add(prefixSpanKey(currentHitFile, relPrefix));
            continue;
        }
        const fm = /^(`{3,}|~{3,})(.*)$/.exec(line);
        if (fm) {
            const marker = fm[1];
            const rest = fm[2];
            if (fenceChar) {
                if (marker[0] === fenceChar && marker.length >= fenceLen && /^[ \t]*$/.test(rest)) {
                    flushFence();
                    fenceChar = null;
                    fenceLen = 0;
                } else {
                    codeBuf.push(line);
                }
            } else if (currentHitFile && (marker[0] !== "`" || !rest.includes("`"))) {
                fenceChar = marker[0];
                fenceLen = marker.length;
                codeBuf = [];
            }
        } else if (fenceChar) codeBuf.push(line);
        else if (!/^\s/.test(line) && line.trim() !== "") currentHitFile = "";
    }
    if (fenceChar) flushFence();
    return [...touched];
}

function statSpanKey(norm, absPathOrDirs) {
    if (typeof absPathOrDirs?.isFile === "function") return absPathOrDirs;
    if (typeof absPathOrDirs === "string") return tryStatSync(absPathOrDirs);
    const dirs = (Array.isArray(absPathOrDirs) ? absPathOrDirs : [absPathOrDirs]).filter(Boolean);
    if (!norm || dirs.length === 0) return null;
    const statContained = (absDir, relPart) => {
        if (!relPart) return null;
        const cand = resolve(absDir, relPart);
        const rel = relative(absDir, cand);
        if (isOutsideRelativePath(rel) || !isWithinRoot(cand, absDir, { allowEqual: false })) return null;
        const st = tryStatSync(cand);
        return st?.isFile() ? st : null;
    };
    const slash = norm.indexOf("/");
    const matchLabeledDir = () => {
        if (slash <= 0) return null;
        for (const d of dirs) {
            const absD = resolve(d);
            const parent = basename(dirname(absD));
            const base = basename(absD);
            const twoSeg = parent && base ? `${parent}/${base}/` : "";
            if (twoSeg && norm.startsWith(twoSeg)) {
                const st = statContained(absD, norm.slice(twoSeg.length));
                if (st) return st;
            }
        }
        const head = norm.slice(0, slash);
        const stripped = norm.slice(slash + 1);
        for (const d of dirs) {
            const absD = resolve(d);
            if (basename(absD) === head) {
                const st = statContained(absD, stripped);
                if (st) return st;
            }
        }
        return null;
    };
    if (dirs.length > 1) {
        const labeled = matchLabeledDir();
        if (labeled) return labeled;
    }
    for (const d of dirs) {
        const st = statContained(resolve(d), norm);
        if (st) return st;
    }
    if (dirs.length === 1) {
        const labeled = matchLabeledDir();
        if (labeled) return labeled;
    }
    return null;
}

// Editors and checkouts can replace a file while preserving its modification time.
export const fileVersion = (st) => `${st.dev}:${st.ino}:${st.ctimeMs}:${st.size}`;

export function stampSeenMtime(agyState, spanKey, absPathOrDirs) {
    if (!agyState || typeof agyState !== "object" || !spanKey) return;
    const key = normalizeRelFile(spanKey);
    const st = key ? statSpanKey(key, absPathOrDirs) : null;
    if (st?.isFile()) {
        if (!agyState.seenMtimes || typeof agyState.seenMtimes !== "object") agyState.seenMtimes = {};
        agyState.seenMtimes[key] = st.mtimeMs;
        (agyState.seenVersions ??= {})[key] = fileVersion(st);
    }
}

export function invalidateSpanIfModified(agyState, spanKey, absPathOrDirs) {
    if (!agyState || typeof agyState !== "object" || !spanKey) return false;
    const key = normalizeRelFile(spanKey);
    const recorded = agyState.seenMtimes?.[key];
    if (typeof recorded !== "number" || !Number.isFinite(recorded)) return false;
    const st = statSpanKey(key, absPathOrDirs);
    const version = agyState.seenVersions?.[key];
    if (!st?.isFile() || recorded !== st.mtimeMs || (version && version !== fileVersion(st))) {
        clearReadWarnings(agyState, key);
        delete agyState.seenSpans?.[key];
        delete agyState.fileSliceCounts?.[key];
        delete agyState.lastFileReadEnd?.[key];
        delete agyState.seenMtimes[key];
        delete agyState.seenVersions?.[key];
        if (agyState.injectedPointers?.length) {
            agyState.injectedPointers = agyState.injectedPointers.filter((ptr) => parsePointerSpan(ptr)?.file !== key);
        }
        return true;
    }
    return false;
}

export function clearReadWarnings(state, key) {
    const prefix = key + ':';
    for (const [list, last] of [['blockedReadKeys', 'lastBlockedReadKey'], ['warnedReadKeys', 'lastWarnedReadKey']]) {
        if (Array.isArray(state[list])) state[list] = state[list].filter(k => !k.startsWith(prefix));
        if (typeof state[last] === 'string' && state[last].startsWith(prefix)) state[last] = null;
    }
}

export function applySeenSpansFilter(askResult, seenSpans, relPrefix = "", revalidate = null) {
    if (!Array.isArray(askResult?.hits) || !seenSpans) return { ask: askResult, dedupedCount: 0 };
    let dedupedCount = 0;
    const hits = askResult.hits.map((h) => {
        const parsed = parsePointerSpan(h?.pointer);
        if (!parsed) return h;
        revalidate?.(parsed.file);
        if (!h.code || h.alreadySeen) return h;
        const runs = extractInlinedSpansByFile(h.code, parsed.file);
        if (runs.length === 0) return h;
        // Validate every embedded file before recording any newly delivered spans.
        let covered = true;
        for (const { file, start, end } of runs) {
            if (file !== parsed.file) revalidate?.(file);
            const pref = prefixSpanKey(file, relPrefix);
            if (pref !== file) revalidate?.(pref);
            if (!isSpanCovered(seenSpans, file, start, end, 1)
                && (pref === file || !isSpanCovered(seenSpans, pref, start, end, 1))) covered = false;
        }
        if (!covered) return h;
        const primaryRuns = runs.filter((r) => r.file === parsed.file);
        const sStart = (primaryRuns[0] ?? runs[0]).start;
        const sEnd = (primaryRuns[primaryRuns.length - 1] ?? runs[runs.length - 1]).end;
        dedupedCount++;
        return { ...h, code: `// [seen: ${parsed.file}:L${sStart}-L${sEnd}]`, alreadySeen: true };
    });
    return dedupedCount === 0 ? { ask: askResult, dedupedCount: 0 } : { ask: { ...askResult, hits }, dedupedCount };
}

export function invalidateEditedSpans(seenSpans, relFile, firstChangedLine = 1, lastChangedLine = null, opts = {}) {
    const normTarget = normalizeRelFile(relFile);
    if (!seenSpans || typeof seenSpans !== "object" || !normTarget) return false;
    const cutoff = Number.isFinite(Number(firstChangedLine)) ? Math.floor(Number(firstChangedLine)) : 1;
    const hasEnd = lastChangedLine != null && Number.isFinite(Number(lastChangedLine)) && Math.floor(Number(lastChangedLine)) >= cutoff;
    const endCutoff = hasEnd ? Math.floor(Number(lastChangedLine)) : null;
    const lineDelta = Number.isFinite(Number(opts?.lineDelta)) ? Math.floor(Number(opts.lineDelta)) : null;
    const prefixLabel = opts?.label ? `${normalizeRelFile(opts.label).replace(/\/+$/, "")}/` : "";
    let changed = false;
    for (const key of Object.keys(seenSpans)) {
        const nk = normalizeRelFile(key);
        const matches = nk === normTarget
            || (prefixLabel && (nk === `${prefixLabel}${normTarget}` || normTarget === `${prefixLabel}${nk}`));
        if (!matches) continue;
        changed = true;
        if (cutoff <= 1 && !hasEnd) { delete seenSpans[key]; continue; }
        const kept = [];
        for (const pair of Array.isArray(seenSpans[key]) ? seenSpans[key] : []) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const s = Number(pair[0]), e = Number(pair[1]);
            if (hasEnd) {
                if (e < cutoff) kept.push([s, e]);
                else if (s > endCutoff && lineDelta !== null) {
                    const ns = s + lineDelta, ne = e + lineDelta;
                    if (ns >= 1 && ne >= ns) kept.push([ns, ne]);
                } else {
                    if (s < cutoff) kept.push([s, cutoff - 1]);
                    if (e > endCutoff && lineDelta !== null) {
                        const ns = endCutoff + 1 + lineDelta, ne = e + lineDelta;
                        if (ns >= 1 && ne >= ns) kept.push([ns, ne]);
                    }
                }
            } else if (s < cutoff) kept.push([s, Math.min(e, cutoff - 1)]);
        }
        if (kept.length > 0) seenSpans[key] = kept;
        else delete seenSpans[key];
    }
    return changed;
}
