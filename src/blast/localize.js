/**
 * Failure / stack-trace-to-symbol auto-localizer (`src/blast/localize.js`).
 * Extracts repo-local frames across JS/TS/Node, Python, Go, Rust, and Luau,
 * resolves enclosing graph symbols + top direct callers, and formats a compact
 * `[plexer root-cause]` block strictly within a UTF-8 byte budget.
 */
import { readFileSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { computeInDegree, isArtifactNode } from "../context/symbol-query.js";
import { stripAnsi } from "../util/ansi.js";
import { isFileLikeNode, tryRealpath, tryStatSync } from "../util/fs.js";
import { NON_SCHEMA_ARTIFACT_LINK_RELATIONS, isInterfaceDispatchEdge } from "../util/graph-types.js";
import { fileUriToPath, toPosixPath } from "../util/paths.js";
import {
    MAX_SOURCE_READ_BYTES,
    isOutsideRelativePath,
    parseNodeSpan,
    resolveSafeRepoFile,
    spanRange,
} from "../util/spans.js";
import { truncateUtf8Bytes } from "../util/truncate.js";

const IGNORED_PATH_PREFIX_RE = /^(?:node:|internal\/|<|webpack:|https?:\/\/|data:|eval\b|anonymous\b)/i;
const VENDOR_SEG_RE = /(?:^|\/)(?:node_modules|site-packages|dist-packages|\.venv|venv)(?:\/|$)/i;
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;
const MAX_REASONABLE_LINE = 1_000_000;

const JS_PAREN_FRAME_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+?):(\d+)(?::(\d+))?\)\s*$/;
const JS_BARE_FRAME_RE = /^\s*at\s+(?:async\s+)?([^\s()]+?):(\d+)(?::(\d+))?\s*$/;
const YAML_PAREN_FRAME_RE =
    /^\s{2,}(?:async\s+)?([A-Za-z_$][\w$.<>]*)\s+\(([^()]+?\.[A-Za-z0-9]{1,8}):(\d+)(?::(\d+))?\)\s*$/;
const NODE_TEST_LOC_RE = /^\s*location:\s*['"]?(.+?):(\d+)(?::(\d+))?['"]?\s*$/;
const NODE_TEST_HEADER_RE = /^\s*test\s+at\s+(.+?):(\d+)(?::(\d+))?\s*$/;
const PY_TRACEBACK_HDR_RE = /^\s*Traceback\s+\(most recent call last\):/i;
const PY_FRAME_RE = /^\s*File\s+"([^"]+)",\s+line\s+(\d+)(?:,\s+in\s+(.+?))?\s*$/;
const RUST_ARROW_RE = /^\s*-->\s+(.+?):(\d+)(?::(\d+))?\s*$/;
const TS_COMPILER_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s()]+?\.[A-Za-z0-9]{1,8})\((\d+),(\d+)\):\s*(?:error|warning)\b/;
const LUAU_SCRIPT_RE = /\bScript\s+['"]([^'"]+)['"],\s+Line\s+(\d+)/i;
const GENERIC_LOC_RE =
    /(?:^|[\s(['"])((?:file:\/\/)?(?:[A-Za-z]:[\\/])?[^\s:'"()[\]]+?\.[A-Za-z0-9]{1,8}):(\d+)(?::(\d+))?(?=$|[:\s,)\]'"])/g;

const ERROR_LINE_RES = [
    /^\s*(?:AssertionError|TypeError|ReferenceError|RangeError|SyntaxError|URIError|EvalError|Error)\b[^\n]*/,
    /^\s*[A-Z][A-Za-z0-9_]*(?:Error|Exception|Failure):\s+[^\n]+/,
    /^\s*error:\s*['"]?([^|\n][^'\n]*)['"]?\s*$/,
    /^\s*(?:E\s+(?:AssertionError|[A-Z]\w*Error|Failed)\b[^\n]*)/,
    /^\s*(?:panic:|thread\s+'[^']+'\s+panicked\s+at\b)[^\n]*/i,
    /^\s*error(?:\[[A-Z0-9]+\])?:\s+[^\n]+/i,
    /^\s*(?:✖|✗|×)\s+[^\n]+/,
    /^\s*---\s+FAIL:\s+[^\n]+/,
    /^\s*FAILED\s+[^\n]+/,
];

const CALLER_REL_RANK = { calls: 0, references: 1, reexports: 2, implements: 3, extends: 4, imports: 5 };

function normalizeFramePath(rawPath, absRoot, realRoot) {
    if (!rawPath || typeof rawPath !== "string") return null;
    let cand = rawPath.trim().replace(/^['"`]+|['"`]+$/g, "");
    if (!cand || IGNORED_PATH_PREFIX_RE.test(cand)) return null;
    if (cand.startsWith("file://")) {
        cand = fileUriToPath(cand);
        if (!cand) return null;
    }
    const posixCand = cand.replace(/\\/g, "/");
    if (IGNORED_PATH_PREFIX_RE.test(posixCand) || VENDOR_SEG_RE.test(posixCand)) return null;

    let rel = null;
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(cand);
    if (isWinAbs && !/^[A-Za-z]:[\\/]/.test(absRoot)) return null;
    if (isAbsolute(cand) || isWinAbs) {
        const directRel = relative(absRoot, cand);
        if (!isOutsideRelativePath(directRel)) {
            rel = directRel;
        } else if (realRoot) {
            const realCand = tryRealpath(cand);
            if (realCand) {
                const rr = relative(realRoot, realCand);
                if (!isOutsideRelativePath(rr)) rel = rr;
            }
        }
        if (!rel) return null;
    } else {
        const cleaned = posixCand.replace(/^\.\//, "");
        if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../") || cleaned.startsWith("..\\"))
            return null;
        const resolved = resolve(absRoot, cleaned);
        const checkedRel = relative(absRoot, resolved);
        if (isOutsideRelativePath(checkedRel)) return null;
        if (!FILE_EXT_RE.test(cleaned) && !tryStatSync(resolved)?.isFile()) return null;
        rel = checkedRel;
    }

    const norm = toPosixPath(rel).replace(/^\.\//, "");
    if (!norm || VENDOR_SEG_RE.test(norm)) return null;
    return norm;
}

function parseLineNum(raw) {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= MAX_REASONABLE_LINE ? n : null;
}

function extractLineFrames(line) {
    let m = JS_PAREN_FRAME_RE.exec(line);
    if (m) return [{ rawPath: m[2], line: parseLineNum(m[3]), col: parseLineNum(m[4]), fn: m[1].trim(), kind: "js" }];
    m = JS_BARE_FRAME_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "js" }];
    m = YAML_PAREN_FRAME_RE.exec(line);
    if (m) return [{ rawPath: m[2], line: parseLineNum(m[3]), col: parseLineNum(m[4]), fn: m[1].trim(), kind: "js" }];
    m = PY_FRAME_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: null, fn: m[3]?.trim() || null, kind: "py" }];
    m = RUST_ARROW_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "compiler" }];
    m = NODE_TEST_LOC_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "meta" }];
    m = NODE_TEST_HEADER_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "meta" }];
    m = TS_COMPILER_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "compiler" }];
    m = LUAU_SCRIPT_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: null, fn: null, kind: "luau" }];

    const out = [];
    GENERIC_LOC_RE.lastIndex = 0;
    while ((m = GENERIC_LOC_RE.exec(line)) !== null) {
        const ln = parseLineNum(m[2]);
        if (ln) out.push({ rawPath: m[1], line: ln, col: parseLineNum(m[3]), fn: null, kind: "generic" });
    }
    return out;
}

export function extractFailureFrames(rawOutput, rootDir, { alreadyStripped = false } = {}) {
    const clean = (alreadyStripped ? String(rawOutput ?? "") : stripAnsi(rawOutput)).replace(/\r\n/g, "\n");
    if (!clean.trim()) return [];
    const absRoot = rootDir ? resolve(rootDir) : process.cwd();
    const realRoot = tryRealpath(absRoot) ?? absRoot;

    const ordered = [];
    const fallbackMeta = [];
    let pyBlock = null;
    const flushPyBlock = () => {
        if (pyBlock && pyBlock.length > 0) {
            pyBlock.reverse();
            ordered.push(...pyBlock);
        }
        pyBlock = null;
    };

    for (const line of clean.split("\n")) {
        if (PY_TRACEBACK_HDR_RE.test(line)) {
            flushPyBlock();
            pyBlock = [];
            continue;
        }
        const candidates = extractLineFrames(line);
        if (candidates.length === 0) {
            if (pyBlock && /^\S/.test(line)) flushPyBlock();
            continue;
        }
        for (const parsed of candidates) {
            if (!parsed.line) continue;
            const file = normalizeFramePath(parsed.rawPath, absRoot, realRoot);
            if (!file) continue;
            const entry = { file, line: parsed.line, col: parsed.col ?? null, fn: parsed.fn ?? null, raw: line.trim() };
            if (parsed.kind === "meta") {
                fallbackMeta.push(entry);
            } else if (pyBlock && parsed.kind === "py") {
                pyBlock.push(entry);
            } else {
                flushPyBlock();
                ordered.push(entry);
            }
        }
    }
    flushPyBlock();

    const unique = [];
    const seen = new Map();
    for (const f of [...ordered, ...fallbackMeta]) {
        const key = `${f.file}:${f.line}`;
        const prev = seen.get(key);
        if (prev) {
            if (!prev.fn && f.fn) prev.fn = f.fn;
            if (!prev.col && f.col) prev.col = f.col;
            continue;
        }
        seen.set(key, f);
        unique.push(f);
    }
    return unique;
}

function extractErrorSummary(rawOutput, { alreadyStripped = false } = {}) {
    const clean = (alreadyStripped ? String(rawOutput ?? "") : stripAnsi(rawOutput)).replace(/\r\n/g, "\n");
    const lines = clean.split("\n");
    for (const re of ERROR_LINE_RES) {
        for (const rawLine of lines) {
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            if (re.test(trimmed)) {
                const msg = trimmed.replace(/\s+/g, " ").trim();
                return msg.length > 160 ? `${msg.slice(0, 157)}...` : msg;
            }
        }
    }
    return "";
}

function findEnclosingSymbol(graph, relPath, line) {
    if (!graph?.nodes?.length) return null;
    const candidates =
        graph._nodesByPath?.get(relPath) ??
        graph.nodes.filter((n) => toPosixPath(String(n.path || "")).replace(/^\.\//, "") === relPath);
    let best = null;
    let bestSpanSize = Infinity;
    for (const node of candidates) {
        if (!node || isFileLikeNode(node)) continue;
        const sp = parseNodeSpan(node);
        if (!sp || line < sp.start || line > sp.end) continue;
        const size = sp.end - sp.start;
        const preferNonContainer =
            best &&
            size === bestSpanSize &&
            /^(?:class|interface|module|struct)$/.test(best.node.kind) &&
            !/^(?:class|interface|module|struct)$/.test(node.kind);
        if (!best || size < bestSpanSize || preferNonContainer) {
            best = { node, sp };
            bestSpanSize = size;
        }
    }
    if (!best) return null;
    const { node, sp } = best;
    return {
        id: node.id,
        name: node.name,
        kind: node.kind,
        span: node.span || `L${sp.start}-L${sp.end}`,
        ...(node.signature ? { signature: node.signature } : {}),
    };
}

function collectTopCallers(graph, targetIds, selfId, limit = 2) {
    if (!graph?.nodes?.length || !targetIds.length) return [];
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const inDegree = computeInDegree(graph);
    const targetSet = new Set(targetIds.filter(Boolean));
    const edges = [];
    if (graph._inEdges) {
        for (const tid of targetSet) for (const e of graph._inEdges.get(tid) ?? []) edges.push(e);
    } else {
        for (const e of graph.edges ?? []) if (targetSet.has(e.target)) edges.push(e);
    }

    const callers = [];
    const seen = new Set();
    for (const e of edges) {
        if (
            !e ||
            e.relation === "contains" ||
            NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) ||
            isInterfaceDispatchEdge(e)
        )
            continue;
        if (!e.source || e.source === selfId || targetSet.has(e.source)) continue;
        const src = byId.get(e.source);
        if (!src || isArtifactNode(src) || !src.path) continue;
        if (seen.has(src.id)) continue;
        seen.add(src.id);
        const line = (Array.isArray(e.sites) && e.sites[0]) || e.line || spanRange(src.span)?.start || null;
        callers.push({
            id: src.id,
            name: src.name || basename(src.path),
            kind: src.kind,
            path: src.path,
            span: src.span || (line ? `L${line}-L${line}` : "L1-L1"),
            relation: e.relation,
            line,
            _rank: CALLER_REL_RANK[e.relation] ?? 9,
            _deg: inDegree.get(src.id) ?? 0,
        });
    }
    callers.sort(
        (a, b) => a._rank - b._rank || b._deg - a._deg || a.path.localeCompare(b.path) || a.name.localeCompare(b.name),
    );
    return callers.slice(0, limit).map(({ _rank, _deg, ...rest }) => rest);
}

function readContextSnippet(absRoot, realRoot, relPath, line, contextLines, fileCache) {
    let lines = fileCache.get(relPath);
    if (lines === undefined) {
        lines = null;
        try {
            const safe = resolveSafeRepoFile(absRoot, realRoot, relPath, { maxBytes: MAX_SOURCE_READ_BYTES });
            if (safe) {
                const raw = readFileSync(safe.realFile, "utf8");
                lines = raw.split(/\r?\n/);
                if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
            }
        } catch {
            lines = null;
        }
        fileCache.set(relPath, lines);
    }
    if (!lines || line < 1 || line > lines.length) return { snippet: "", snippetLines: [] };
    const radius = Math.max(0, Number(contextLines) || 0);
    const start = Math.max(1, line - radius);
    const end = Math.min(lines.length, line + radius);
    const width = String(end).length;
    const snippetLines = [];
    for (let ln = start; ln <= end; ln++) {
        const text = lines[ln - 1] ?? "";
        const isFailing = ln === line;
        snippetLines.push({ line: ln, text, isFailing });
    }
    const snippet = snippetLines
        .map((s) => `${s.isFailing ? ">" : " "} ${String(s.line).padStart(width, " ")} | ${s.text}`)
        .join("\n");
    return { snippet, snippetLines };
}

export function localizeFailureToSymbols(
    rootDir,
    graph,
    rawOutput,
    { maxFrames = 3, maxBytes = 1400, contextLines = 3 } = {},
) {
    const absRoot = rootDir ? resolve(rootDir) : process.cwd();
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const cleanOutput = stripAnsi(rawOutput);
    const allFrames = extractFailureFrames(cleanOutput, absRoot, { alreadyStripped: true });
    const errorSummary = extractErrorSummary(cleanOutput, { alreadyStripped: true });
    const cap = Math.max(1, Number(maxFrames) || 3);
    const budget = Math.max(120, Number(maxBytes) || 1400);
    const fileCache = new Map();

    const localizedFrames = [];
    for (const f of allFrames.slice(0, cap)) {
        const symbol = findEnclosingSymbol(graph, f.file, f.line);
        const callers = symbol
            ? collectTopCallers(graph, [symbol.id], symbol.id, 2)
            : collectTopCallers(graph, [f.file], f.file, 2);
        const { snippet, snippetLines } = readContextSnippet(
            absRoot,
            realRoot,
            f.file,
            f.line,
            contextLines,
            fileCache,
        );
        localizedFrames.push({
            file: f.file,
            line: f.line,
            col: f.col,
            fn: f.fn,
            symbol,
            callers,
            snippet,
            snippetLines,
        });
    }

    return {
        ok: localizedFrames.length > 0,
        errorSummary,
        maxBytes: budget,
        totalFrames: allFrames.length,
        frames: localizedFrames,
    };
}

function renderFrameBlock(frame, index, snippetMode = "full") {
    const loc = `${frame.file}:${frame.line}`;
    const symPart = frame.symbol
        ? ` in ${frame.symbol.name} (${frame.symbol.kind} ${frame.symbol.span})`
        : frame.fn
          ? ` in ${frame.fn}`
          : "";
    const lines = [`#${index + 1} ${loc}${symPart}`];
    if (Array.isArray(frame.callers) && frame.callers.length > 0) {
        const callerText = frame.callers
            .map((c) => `${c.name} (${c.path}:${c.line ? `L${c.line}` : c.span})`)
            .join(", ");
        lines.push(`  callers: ${callerText}`);
    }
    if (snippetMode !== "none" && Array.isArray(frame.snippetLines) && frame.snippetLines.length > 0) {
        let chosen = frame.snippetLines;
        if (snippetMode === "tight") {
            chosen = frame.snippetLines.filter((s) => Math.abs(s.line - frame.line) <= 1);
        } else if (snippetMode === "line") {
            chosen = frame.snippetLines.filter((s) => s.isFailing);
        }
        const width = String(chosen[chosen.length - 1]?.line ?? frame.line).length;
        for (const s of chosen) {
            const text = s.text.length > 140 ? `${s.text.slice(0, 137)}...` : s.text;
            lines.push(`  ${s.isFailing ? ">" : " "} ${String(s.line).padStart(width, " ")} | ${text}`);
        }
    }
    return lines.join("\n");
}

export function formatLocalizedFailure(localized, opts = {}) {
    if (!localized || !Array.isArray(localized.frames) || localized.frames.length === 0) return "";
    const maxBytes = Math.max(80, Number(opts.maxBytes ?? localized.maxBytes ?? 1400) || 1400);
    const header = localized.errorSummary ? `[plexer root-cause] ${localized.errorSummary}` : "[plexer root-cause]";

    const parts = [header];
    let used = Buffer.byteLength(header, "utf8");
    let emitted = 0;

    for (let i = 0; i < localized.frames.length; i++) {
        const frame = localized.frames[i];
        let placed = false;
        for (const mode of ["full", "tight", "line", "none"]) {
            const block = renderFrameBlock(frame, i, mode);
            const needed = 1 + Buffer.byteLength(block, "utf8");
            if (used + needed <= maxBytes) {
                parts.push(block);
                used += needed;
                emitted++;
                placed = true;
                break;
            }
        }
        if (!placed) break;
    }

    const remaining = Math.max(0, (localized.totalFrames ?? localized.frames.length) - emitted);
    if (remaining > 0) {
        const note = `... (+${remaining} more frame${remaining === 1 ? "" : "s"})`;
        if (used + 1 + Buffer.byteLength(note, "utf8") <= maxBytes) parts.push(note);
    }

    const rendered = parts.join("\n");
    return Buffer.byteLength(rendered, "utf8") <= maxBytes ? rendered : truncateUtf8Bytes(rendered, maxBytes, "...");
}
