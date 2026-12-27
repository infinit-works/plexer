import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { compileSafeUserRegex } from "../search/user-regexp.js";
import { tryLstatSync, tryRealpath } from "../util/fs.js";
import { isLexicallyWithin } from "../util/paths.js";
import { sliceUtf8Head as sliceUtf8Bytes } from "./filters/ansi.js";

const MAX_SPILL_READ_BYTES = 16 * 1024 * 1024;
const SPILL_DIR_RE = /^plexer-exec-logs(?:-[A-Za-z0-9_.-]+)?$/;
const SPILL_HINT_PATH_RE = /saved:\s+(.+?\.log)(?:\s+—|\s*\]|$)/;
const shellQuote = (s) => `'${String(s ?? "").replace(/'/g, "'\\''")}'`;

const ERROR_KEYS = new Set([
    "error",
    "errors",
    "failure",
    "failures",
    "diagnostics",
    "exception",
    "exceptions",
    "stderr",
    "traceback",
    "stack",
]);
const MESSAGE_KEYS = new Set(["message", "detail", "details", "reason"]);

const LOG_ERROR_RE =
    /(?:\b(?:ERROR|FATAL|CRITICAL|PANIC|FAIL|FAILED)\b|^\s*(?:\[?(?:error|fatal|crit|fail)\]?[:\s]|✖|✗|❌|E\s{2,})|\b(?:[A-Z]\w*Error|[A-Z]\w*Exception|Traceback\s*\(most recent call last\)|AssertionError|error\[E\d+\]|error\s+TS\d+:|Segmentation fault|UnhandledPromiseRejection)\b)/;
const LOG_WARN_RE = /(?:\b(?:WARN|WARNING)\b|^\s*\[?warn(?:ing)?\]?[:\s])/i;
const MD_HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/;
const MD_SECTION_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;

const byteLen = (s) => Buffer.byteLength(s, "utf8");
const formatBytes = (n) =>
    n < 1024 ? `${n}B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;

function capTextBytes(text, maxBytes, suffix = "") {
    if (byteLen(text) <= maxBytes) return { text, truncated: false };
    const budget = Math.max(0, maxBytes - byteLen(suffix));
    if (budget === 0) return { text: sliceUtf8Bytes(text, maxBytes), truncated: true };
    return { text: `${sliceUtf8Bytes(text, budget)}${suffix}`, truncated: true };
}

function fitLinesBudget(lines, budgetBytes, overflowFn = null, reserve = 36) {
    const out = [];
    let used = 0;
    for (let i = 0; i < lines.length; i++) {
        const lb = byteLen(lines[i]) + (out.length > 0 ? 1 : 0);
        const limit = i < lines.length - 1 ? budgetBytes - reserve : budgetBytes;
        if (used + lb > limit && out.length > 0) {
            if (overflowFn) out.push(overflowFn(lines.length - i));
            return { lines: out, truncated: true, shown: i };
        }
        out.push(lines[i]);
        used += lb;
    }
    return { lines: out, truncated: false, shown: lines.length };
}

function extractSpillPath(spillPath, spillHint) {
    if (spillPath && typeof spillPath === "string") return spillPath.trim();
    const m = typeof spillHint === "string" ? SPILL_HINT_PATH_RE.exec(spillHint) : null;
    return m ? m[1] : "";
}

function inlinePreview(val, maxChars = 140) {
    let s;
    try {
        s = JSON.stringify(val);
    } catch {
        s = String(val);
    }
    if (s === undefined) return "undefined";
    return s.length <= maxChars ? s : `${s.slice(0, Math.max(16, maxChars - 1))}…`;
}

function describeArrayShape(arr) {
    if (arr.length === 0) return "";
    const first = arr[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
        const ks = Object.keys(first);
        return ` of {${ks.slice(0, 6).join(", ")}${ks.length > 6 ? `, +${ks.length - 6}` : ""}}`;
    }
    return Array.isArray(first) ? " of array" : ` of ${typeof first}`;
}

function isNonEmptyVal(val) {
    if (val === null || val === undefined || val === false || val === 0 || val === "") return false;
    return Array.isArray(val) ? val.length > 0 : typeof val === "object" ? Object.keys(val).length > 0 : true;
}

function collectErrorEntries(node, prefix = "", depth = 0, out = [], seen = new Set()) {
    if (depth > 3 || !node || typeof node !== "object" || seen.has(node) || out.length >= 12) return out;
    seen.add(node);
    if (Array.isArray(node)) {
        for (let i = 0; i < Math.min(node.length, 50) && out.length < 12; i++) {
            const item = node[i];
            if (!item || typeof item !== "object") continue;
            const path = prefix ? `${prefix}.${i}` : String(i);
            if (
                isNonEmptyVal(item.error) ||
                isNonEmptyVal(item.errors) ||
                item.ok === false ||
                item.status === "failed" ||
                item.level === "error" ||
                item.level === "fatal"
            ) {
                out.push({ path, value: item });
            } else if (depth < 2) {
                collectErrorEntries(item, path, depth + 1, out, seen);
            }
        }
        return out;
    }
    for (const [k, v] of Object.entries(node)) {
        if (out.length >= 12) break;
        const lower = k.toLowerCase();
        const path = prefix ? `${prefix}.${k}` : k;
        if (ERROR_KEYS.has(lower) && isNonEmptyVal(v)) out.push({ path, value: v });
        else if (depth === 0 && MESSAGE_KEYS.has(lower) && typeof v === "string" && v.trim())
            out.push({ path, value: v });
        else if (v && typeof v === "object") collectErrorEntries(v, path, depth + 1, out, seen);
    }
    return out;
}

function tryParseJsonOrJsonl(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === "object") return { mode: "json", data: parsed };
        } catch {
            /* fall through to JSONL */
        }
    }
    const nonEmpty = trimmed
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    if (nonEmpty.length < 3 || (!nonEmpty[0].startsWith("{") && !nonEmpty[0].startsWith("["))) return null;
    const records = [];
    for (const line of nonEmpty) {
        if (!line.startsWith("{") && !line.startsWith("[")) continue;
        try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object") records.push(parsed);
        } catch {
            /* skip non-JSON line */
        }
    }
    return records.length >= 3 && records.length / nonEmpty.length >= 0.7 ? { mode: "jsonl", data: records } : null;
}

function formatErrorSection(entries, budgetBytes) {
    if (entries.length === 0 || budgetBytes < 60) return [];
    const lines = ["errors/diagnostics (verbatim):"];
    let used = byteLen(lines[0]) + 1,
        shown = 0;
    for (const { path, value } of entries) {
        const full = `  ${path}: ${typeof value === "string" ? value : JSON.stringify(value)}`;
        const lb = byteLen(full) + 1;
        if (used + lb <= budgetBytes) {
            lines.push(full);
            used += lb;
            shown++;
            continue;
        }
        if (Array.isArray(value) && value.length > 1) {
            const head = `  ${path}[${value.length}]:`;
            if (used + byteLen(head) + 1 >= budgetBytes) break;
            lines.push(head);
            used += byteLen(head) + 1;
            let n = 0;
            for (const item of value) {
                const row = `    - ${typeof item === "string" ? item : JSON.stringify(item)}`;
                if (used + byteLen(row) + 1 > budgetBytes - 36) break;
                lines.push(row);
                used += byteLen(row) + 1;
                n++;
            }
            if (n < value.length) lines.push(`    … (+${value.length - n} more)`);
            shown++;
            break;
        }
        const rem = budgetBytes - used - 2;
        if (rem > 40) {
            lines.push(`${sliceUtf8Bytes(full, rem - 1)}…`);
            shown++;
        }
        break;
    }
    if (shown === 0) return [];
    if (shown < entries.length) lines.push(`  … (+${entries.length - shown} more error fields)`);
    return lines;
}

function digestJson(raw, rawBytes, cap, spillPath) {
    const parsed = tryParseJsonOrJsonl(raw);
    if (!parsed) return null;
    const { mode, data } = parsed;
    const isArr = Array.isArray(data);
    const errorEntries = collectErrorEntries(data);
    let suggestedKey = errorEntries[0]?.path || "";

    const header =
        mode === "jsonl"
            ? `[smart-digest · jsonl · ${data.length} records · ${formatBytes(rawBytes)}]`
            : isArr
              ? `[smart-digest · json · array[${data.length}] · ${formatBytes(rawBytes)}]`
              : `[smart-digest · json · object · ${Object.keys(data).length} keys · ${formatBytes(rawBytes)}]`;

    const schemaLines = [];
    if (mode === "jsonl" || isArr) {
        if (!suggestedKey) suggestedKey = "0";
        const shape = describeArrayShape(data);
        if (shape) schemaLines.push(`shape: ${mode === "jsonl" ? "jsonl" : "array"}[${data.length}]${shape}`);
        if (data.length > 0) schemaLines.push(`  first: ${inlinePreview(data[0], 180)}`);
        if (data.length > 1) schemaLines.push(`  last:  ${inlinePreview(data[data.length - 1], 180)}`);
    } else {
        const entries = Object.entries(data);
        let largestKey = entries[0]?.[0] || "",
            largestLen = -1;
        schemaLines.push("keys:");
        for (const [k, v] of entries.slice(0, 40)) {
            if (Array.isArray(v)) {
                if (v.length > largestLen) {
                    largestLen = v.length;
                    largestKey = k;
                }
                schemaLines.push(`  ${k}[${v.length}]${describeArrayShape(v)}`);
                if (v.length > 0) schemaLines.push(`    first: ${inlinePreview(v[0], 140)}`);
                if (v.length > 1) schemaLines.push(`    last:  ${inlinePreview(v[v.length - 1], 140)}`);
            } else if (v && typeof v === "object") {
                const subKeys = Object.keys(v);
                if (subKeys.length > largestLen) {
                    largestLen = subKeys.length;
                    largestKey = k;
                }
                const preview =
                    subKeys.length <= 4
                        ? inlinePreview(v, 140)
                        : `{${subKeys.slice(0, 8).join(", ")}${subKeys.length > 8 ? `, +${subKeys.length - 8}` : ""}}`;
                schemaLines.push(`  ${k}: ${preview}`);
            } else {
                schemaLines.push(`  ${k}: ${inlinePreview(v, 100)}`);
            }
        }
        if (entries.length > 40) schemaLines.push(`  … (+${entries.length - 40} more keys)`);
        if (!suggestedKey) suggestedKey = largestKey || "0";
    }

    const drillLine = spillPath
        ? `drill-down: plexer read ${shellQuote(spillPath)} --query ${shellQuote(suggestedKey)}`
        : "";
    const avail = Math.max(120, cap - byteLen(header) - (drillLine ? byteLen(drillLine) + 1 : 0) - 2);
    const errorLines = formatErrorSection(errorEntries, errorEntries.length > 0 ? Math.floor(avail * 0.6) : 0);
    const errUsed = errorLines.length > 0 ? byteLen(errorLines.join("\n")) + 1 : 0;
    const keptSchema = fitLinesBudget(schemaLines, Math.max(80, avail - errUsed), () => "  … (truncated)", 20).lines;

    const text = capTextBytes(
        [header, ...keptSchema, ...errorLines, ...(drillLine ? [drillLine] : [])].join("\n"),
        cap,
    ).text;
    const compressedBytes = byteLen(text);
    return compressedBytes < rawBytes ? { kind: "json", text, rawBytes, compressedBytes } : null;
}

function parseMarkdownHeadings(lines, headingRe) {
    const headings = [];
    let fenceChar = "";
    let fenceLen = 0;
    for (let i = 0; i < lines.length; i++) {
        const fm = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
        if (fm) {
            if (!fenceChar) {
                fenceChar = fm[1][0];
                fenceLen = fm[1].length;
            } else if (fm[1][0] === fenceChar && fm[1].length >= fenceLen) {
                fenceChar = "";
                fenceLen = 0;
            }
            continue;
        }
        if (fenceChar) continue;
        const hm = headingRe.exec(lines[i]);
        if (hm) headings.push({ level: hm[1].length, hashes: hm[1], title: hm[2].trim(), lineIdx: i });
    }
    return headings;
}

function digestMarkdown(raw, rawBytes, cap, spillPath) {
    const lines = raw.split("\n");
    const headings = parseMarkdownHeadings(lines, MD_HEADING_RE);
    if (headings.length < 4) return null;

    const prefixBytes = new Array(lines.length + 1);
    prefixBytes[0] = 0;
    for (let i = 0; i < lines.length; i++) prefixBytes[i + 1] = prefixBytes[i] + byteLen(lines[i]) + 1;

    const header = `[smart-digest · markdown · ${headings.length} headings · ${lines.length} lines · ${formatBytes(rawBytes)}]`;
    const drillLine = spillPath
        ? `drill-down: plexer read ${shellQuote(spillPath)} --section ${shellQuote(headings[0].title)}`
        : "";
    const entries = headings.map((h, idx) => {
        const start = h.lineIdx + 1;
        const end = idx + 1 < headings.length ? headings[idx + 1].lineIdx : lines.length;
        const range = `L${start}-L${Math.max(start, end)}`;
        return `${range.padEnd(11)} ${h.hashes} ${h.title} (${formatBytes(Math.max(0, prefixBytes[end] - prefixBytes[h.lineIdx]))})`;
    });

    const budget = Math.max(120, cap - byteLen(header) - (drillLine ? byteLen(drillLine) + 1 : 0) - 2);
    const kept = fitLinesBudget(entries, budget, (rem) => `… (+${rem} more headings)`).lines;
    const text = capTextBytes([header, ...kept, ...(drillLine ? [drillLine] : [])].join("\n"), cap).text;
    const compressedBytes = byteLen(text);
    return compressedBytes < rawBytes ? { kind: "markdown", text, rawBytes, compressedBytes } : null;
}

const normalizeLogTemplate = (line) =>
    line
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<TS>")
        .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TIME>")
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
        .replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
        .replace(
            /\b(?:pid|tid|worker|thread|req|request|trace|span)(?:[=:#-]+[0-9a-f-]{2,}|\s+(?=[0-9a-f-]*\d)[0-9a-f-]{2,})\b/gi,
            "<ID>",
        )
        .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi, "<HEX>")
        .replace(/\d+/g, "<N>")
        .replace(/\s+/g, " ")
        .trim();

function digestLogs(raw, rawBytes, cap, spillPath) {
    const lines = raw.split("\n");
    const groups = new Map();
    const errorLines = [];
    let firstWarn = null,
        nonEmpty = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        nonEmpty++;
        const lineNo = i + 1;
        if (LOG_ERROR_RE.test(line)) errorLines.push({ lineNo, text: line });
        else if (!firstWarn && LOG_WARN_RE.test(line)) firstWarn = { lineNo, text: line };
        const tpl = normalizeLogTemplate(line);
        const g = groups.get(tpl);
        if (g) {
            g.count++;
            g.lastLine = lineNo;
        } else groups.set(tpl, { count: 1, firstLine: lineNo, lastLine: lineNo, sample: line });
    }
    if (nonEmpty < 6) return null;

    let repeated = 0;
    for (const g of groups.values()) if (g.count > 1) repeated += g.count - 1;
    const isRepetitive = repeated >= 4 && repeated / nonEmpty >= 0.25;
    const hasEmbeddedErrors = errorLines.length >= 1 && nonEmpty >= 15 && errorLines.length < nonEmpty * 0.5;
    if (!isRepetitive && !hasEmbeddedErrors) return null;

    const header = `[smart-digest · logs · ${lines.length} lines · ${groups.size} templates · ${errorLines.length} errors · ${formatBytes(rawBytes)}]`;
    const drillLine = spillPath
        ? `drill-down: plexer read ${shellQuote(spillPath)} --query ${shellQuote(errorLines.length > 0 ? "ERROR|FAIL" : firstWarn ? "WARN" : "pattern")}`
        : "";
    const avail = Math.max(120, cap - byteLen(header) - (drillLine ? byteLen(drillLine) + 1 : 0) - 2);
    const sections = [header];
    let used = 0;

    if (errorLines.length > 0) {
        const rows = errorLines.map(
            (e) => `  L${e.lineNo}: ${e.text.length > 240 ? `${e.text.slice(0, 239)}…` : e.text}`,
        );
        const kept = fitLinesBudget(rows, Math.floor(avail * 0.6) - 8, (rem) => `  … (+${rem} more error lines)`).lines;
        const block = ["errors:", ...kept];
        sections.push(...block);
        used += byteLen(block.join("\n")) + 1;
    }
    if (firstWarn && avail - used > 80) {
        const w = `first warning:\n  L${firstWarn.lineNo}: ${firstWarn.text.length > 220 ? `${firstWarn.text.slice(0, 219)}…` : firstWarn.text}`;
        sections.push(w);
        used += byteLen(w) + 1;
    }

    const sorted = [...groups.values()].sort((a, b) => b.count - a.count || a.firstLine - b.firstLine);
    const tplRows = sorted.map((g) => {
        const span = g.firstLine === g.lastLine ? `L${g.firstLine}` : `L${g.firstLine}..L${g.lastLine}`;
        const sample = g.sample.length > 180 ? `${g.sample.slice(0, 179)}…` : g.sample;
        return `  ${g.count > 1 ? `(×${g.count}) ` : ""}${span}: ${sample}`;
    });
    const keptTpl = fitLinesBudget(
        tplRows,
        Math.max(80, avail - used - 12),
        (rem) => `  … (+${rem} more templates)`,
    ).lines;
    sections.push("templates:", ...keptTpl);
    if (drillLine) sections.push(drillLine);

    const text = capTextBytes(sections.join("\n"), cap).text;
    const compressedBytes = byteLen(text);
    return compressedBytes < rawBytes ? { kind: "logs", text, rawBytes, compressedBytes } : null;
}

export function smartDigest(text, { maxBytes = 4000, spillPath = "", spillHint = "" } = {}) {
    const raw = String(text ?? "");
    const rawBytes = byteLen(raw);
    const none = { kind: null, text: null, rawBytes, compressedBytes: rawBytes };
    if (rawBytes === 0) return none;
    const cap = Math.max(400, Number(maxBytes) || 4000);
    const resolvedSpill = extractSpillPath(spillPath, spillHint);
    return (
        digestJson(raw, rawBytes, cap, resolvedSpill) ||
        digestMarkdown(raw, rawBytes, cap, resolvedSpill) ||
        digestLogs(raw, rawBytes, cap, resolvedSpill) ||
        none
    );
}

function allowedSpillRoots() {
    const roots = new Set();
    const home = homedir();
    const cands = [
        tmpdir(),
        process.env.TMPDIR,
        process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, "plexer") : null,
        home ? join(home, ".cache", "plexer") : null,
        "/tmp",
        "/private/tmp",
    ];
    for (const cand of cands) {
        if (!cand || typeof cand !== "string") continue;
        const abs = resolve(cand);
        roots.add(abs);
        const real = tryRealpath(abs);
        if (real) roots.add(real);
    }
    return [...roots];
}

function isSpillWithinRoots(candidate, roots) {
    const parent = dirname(candidate);
    return (
        SPILL_DIR_RE.test(basename(parent)) &&
        roots.some((r) => isLexicallyWithin(r, dirname(parent), { allowEqual: true }))
    );
}

function isOwnedSpillParentDir(parentDir, expectedUid = null) {
    const st = tryLstatSync(parentDir);
    if (!st) return null;
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
        const uid = typeof expectedUid === "number" ? expectedUid : process.getuid();
        if (st.uid !== uid) return false;
        if ((st.mode & 0o077) !== 0) return false;
    }
    return true;
}

export function isExecSpillPath(filePath, opts = {}) {
    if (!filePath || typeof filePath !== "string" || filePath.includes("\0")) return false;
    const abs = resolve(filePath);
    const base = basename(abs);
    if (!base || base === "." || base === "..") return false;
    const roots = allowedSpillRoots();
    if (!isSpillWithinRoots(abs, roots)) return false;
    const expectedUid = typeof opts?.expectedUid === "number" ? opts.expectedUid : null;
    const parentCheck = isOwnedSpillParentDir(dirname(abs), expectedUid);
    if (parentCheck === false) return false;
    const lst = tryLstatSync(abs);
    if (lst) {
        if (lst.isDirectory() || lst.isSymbolicLink()) return false;
        if (parentCheck !== true) return false;
        const real = tryRealpath(abs);
        if (!real || !isSpillWithinRoots(real, roots)) return false;
        if (isOwnedSpillParentDir(dirname(real), expectedUid) !== true) return false;
    }
    return true;
}

function readRegularFileBounded(filePath, opts = {}) {
    if (!filePath || typeof filePath !== "string" || filePath.includes("\0"))
        return { ok: false, error: "Invalid file path" };
    const abs = resolve(filePath);
    const expectedUid = typeof opts?.expectedUid === "number" ? opts.expectedUid : null;
    if (SPILL_DIR_RE.test(basename(dirname(abs)))) {
        const parentCheck = isOwnedSpillParentDir(dirname(abs), expectedUid);
        if (parentCheck === false) {
            return { ok: false, error: `Untrusted spill parent directory: ${dirname(abs)}` };
        }
    }
    let fd = -1;
    try {
        const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
        fd = openSync(abs, openFlags);
        const st = fstatSync(fd);
        if (!st.isFile()) return { ok: false, error: `Not a regular file: ${abs}` };
        const toRead = Math.min(st.size, MAX_SPILL_READ_BYTES);
        const buf = Buffer.allocUnsafe(toRead);
        let offset = 0;
        while (offset < toRead) {
            const n = readSync(fd, buf, offset, toRead - offset, offset);
            if (n <= 0) break;
            offset += n;
        }
        return {
            ok: true,
            content: buf.subarray(0, offset).toString("utf8"),
            fileBytes: st.size,
            readTruncated: st.size > MAX_SPILL_READ_BYTES,
        };
    } catch (err) {
        return { ok: false, error: err?.message || `Unable to read file: ${abs}` };
    } finally {
        if (fd >= 0) {
            try {
                closeSync(fd);
            } catch {
                /* ignore */
            }
        }
    }
}

function resolveJsonDottedPath(root, expr) {
    const segs = String(expr)
        .trim()
        .replace(/^\./, "")
        .replace(/\[(\d+)\]/g, ".$1")
        .split(".")
        .filter(Boolean);
    if (segs.length === 0) return { found: false };
    let cur = root;
    for (const seg of segs) {
        if (cur === null || cur === undefined || typeof cur !== "object") return { found: false };
        if (Array.isArray(cur)) {
            if (!/^\d+$/.test(seg)) return { found: false };
            const idx = Number(seg);
            if (idx < 0 || idx >= cur.length) return { found: false };
            cur = cur[idx];
        } else {
            if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false };
            cur = cur[seg];
        }
    }
    return { found: true, value: cur };
}

function formatNumberedSlice(lines, startIdx, endIdx, maxBytes) {
    const numbered = [];
    for (let i = startIdx; i <= endIdx && i < lines.length; i++) numbered.push(`L${i + 1}: ${lines[i]}`);
    const fit = fitLinesBudget(numbered, maxBytes, (rem) => `… (+${rem} more lines truncated to ${maxBytes}B)`, 48);
    const text = capTextBytes(fit.lines.join("\n"), maxBytes).text;
    const truncated = fit.truncated || byteLen(numbered.join("\n")) > maxBytes;
    return { text, truncated, endLine: Math.max(startIdx + 1, startIdx + Math.max(1, fit.shown)) };
}

function queryByPattern(lines, expr, maxBytes, totalLines, fileBytes) {
    let re = null,
        needle = "";
    try {
        re = compileSafeUserRegex(expr, "i");
    } catch {
        needle = expr.toLowerCase();
    }

    const hits = [];
    for (let i = 0; i < lines.length; i++) {
        if (re ? re.test(lines[i]) : lines[i].toLowerCase().includes(needle)) hits.push(i);
    }
    if (hits.length === 0) {
        return {
            ok: true,
            mode: "query",
            text: capTextBytes(`[no matches for query: ${expr}]`, maxBytes).text,
            truncated: false,
            totalLines,
            fileBytes,
            matchCount: 0,
        };
    }

    const ranges = [];
    for (const idx of hits) {
        const lo = Math.max(0, idx - 2),
            hi = Math.min(lines.length - 1, idx + 2);
        if (ranges.length > 0 && lo <= ranges[ranges.length - 1][1] + 1)
            ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], hi);
        else ranges.push([lo, hi]);
    }

    const rendered = [];
    for (let r = 0; r < ranges.length; r++) {
        if (r > 0) rendered.push("--");
        for (let i = ranges[r][0]; i <= ranges[r][1]; i++) rendered.push(`L${i + 1}: ${lines[i]}`);
    }
    const fit = fitLinesBudget(
        rendered,
        maxBytes,
        () => `… (${hits.length} total matches, truncated to ${maxBytes}B)`,
        48,
    );
    const capped = capTextBytes(fit.lines.join("\n"), maxBytes);
    return {
        ok: true,
        mode: "query",
        text: capped.text,
        truncated: fit.truncated || capped.truncated,
        totalLines,
        fileBytes,
        matchCount: hits.length,
    };
}

export function querySpillFile(
    spillPath,
    { query = null, section = null, startLine = null, endLine = null, maxBytes = 6000, expectedUid = null } = {},
) {
    const cap = Math.max(200, Number(maxBytes) || 6000);
    const read = readRegularFileBounded(spillPath, { expectedUid });
    if (!read.ok) return { ok: false, error: read.error, text: "", truncated: false, totalLines: 0, fileBytes: 0 };

    const { content, fileBytes, readTruncated } = read;
    const lines = content.split("\n");
    const totalLines = lines.length;

    if (query !== null && query !== undefined && String(query).trim()) {
        const expr = String(query).trim();
        const trimmed = content.trim();
        if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
            try {
                const hit = resolveJsonDottedPath(JSON.parse(trimmed), expr);
                if (hit.found) {
                    const body = typeof hit.value === "string" ? hit.value : JSON.stringify(hit.value, null, 2);
                    const capped = capTextBytes(`[json path: ${expr}]\n${body}`, cap, `\n… [truncated to ${cap}B]`);
                    return {
                        ok: true,
                        mode: "json-path",
                        text: capped.text,
                        truncated: capped.truncated || readTruncated,
                        totalLines,
                        fileBytes,
                        matchCount: 1,
                    };
                }
            } catch {
                /* fall through to line regex/substring search */
            }
        }
        return queryByPattern(lines, expr, cap, totalLines, fileBytes);
    }

    if (section !== null && section !== undefined && String(section).trim()) {
        const needle = String(section).trim().toLowerCase();
        const headings = parseMarkdownHeadings(lines, MD_SECTION_HEADING_RE);
        let idx = headings.findIndex((h) => h.title.toLowerCase() === needle);
        if (idx < 0) idx = headings.findIndex((h) => h.title.toLowerCase().includes(needle));
        if (idx < 0) {
            const avail = headings
                .slice(0, 20)
                .map((h) => `  L${h.lineIdx + 1}: ${h.hashes} ${h.title}`)
                .join("\n");
            const msg = avail
                ? `Section not found: ${section}\nAvailable headings:\n${avail}`
                : `Section not found: ${section}`;
            return {
                ok: false,
                mode: "section",
                error: `Section not found: ${section}`,
                text: capTextBytes(msg, cap).text,
                truncated: false,
                totalLines,
                fileBytes,
                matchedHeading: null,
            };
        }
        const target = headings[idx];
        let endIdx = lines.length - 1;
        for (let j = idx + 1; j < headings.length; j++) {
            if (headings[j].level <= target.level) {
                endIdx = headings[j].lineIdx - 1;
                break;
            }
        }
        while (endIdx > target.lineIdx && !lines[endIdx].trim()) endIdx--;
        const sliced = formatNumberedSlice(lines, target.lineIdx, endIdx, cap);
        return {
            ok: true,
            mode: "section",
            text: sliced.text,
            truncated: sliced.truncated || readTruncated,
            totalLines,
            fileBytes,
            matchedHeading: target.title,
            startLine: target.lineIdx + 1,
            endLine: sliced.endLine,
        };
    }

    if (startLine !== null || endLine !== null) {
        const s = Math.max(
            1,
            Number.isFinite(Number(startLine)) && Number(startLine) > 0 ? Math.floor(Number(startLine)) : 1,
        );
        const e = Math.min(
            totalLines,
            Number.isFinite(Number(endLine)) && Number(endLine) > 0 ? Math.floor(Number(endLine)) : totalLines,
        );
        if (s > totalLines || e < s)
            return {
                ok: true,
                mode: "lines",
                text: "",
                truncated: false,
                totalLines,
                fileBytes,
                startLine: s,
                endLine: e,
            };
        const sliced = formatNumberedSlice(lines, s - 1, e - 1, cap);
        return {
            ok: true,
            mode: "lines",
            text: sliced.text,
            truncated: sliced.truncated || readTruncated,
            totalLines,
            fileBytes,
            startLine: s,
            endLine: sliced.endLine,
        };
    }

    const digest = smartDigest(content, { maxBytes: cap, spillPath });
    if (digest.kind && digest.text)
        return { ok: true, mode: "digest", text: digest.text, truncated: true, totalLines, fileBytes };
    const sliced = formatNumberedSlice(lines, 0, totalLines - 1, cap);
    return {
        ok: true,
        mode: "lines",
        text: sliced.text,
        truncated: sliced.truncated || readTruncated,
        totalLines,
        fileBytes,
        startLine: 1,
        endLine: sliced.endLine,
    };
}
