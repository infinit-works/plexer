/** Finds the symbols of this repository that a failure or stack trace points to, and who calls them. */
import { readFileSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { computeInDegree } from "../context/symbol-query.js";
import { stripAnsi } from "../util/ansi.js";
import { isFileLikeNode, tryRealpath, tryStatSync } from "../util/fs.js";
import { isArtifactNode, NON_SCHEMA_ARTIFACT_LINK_RELATIONS, isInterfaceDispatchEdge } from "../util/graph-types.js";
import { fileUriToPath, isTestPath, toPosixPath } from "../util/paths.js";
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
const PYTEST_SHORT_TB_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s:]+\.py):(\d+):\s+in\s+(\S+)\s*$/;
const RUST_ARROW_RE = /^\s*-->\s+(.+?):(\d+)(?::(\d+))?\s*$/;
const RUST_PANIC_RE = /panicked\s+at\s+(?:(?:'[^']*',\s*)?)((?:[A-Za-z]:[\\/])?[^:\s,'"]+):(\d+):(\d+)/;
const GO_FRAME_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s:]+\.go):(\d+)(?::(\d+))?(?:\s+\+0x[0-9a-f]+|\s*:)/i;
const TS_COMPILER_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s()]+?\.[A-Za-z0-9]{1,8})\((\d+),(\d+)\):\s*(?:error|warning)\b/;
const LUAU_SCRIPT_RE = /\bScript\s+['"]([^'"]+)['"],\s+Line\s+(\d+)/i;
const BIOME_HEADER_RE =
    /^\s*((?:[A-Za-z]:[\\/])?[^\s:()]+?\.[A-Za-z0-9]{1,8})\s+(?:format|lint\/\S+|assist\/\S+|parse|organizeImports|check)\b(?:\s+\S+)*\s*(?:[━═─⎯]{3,}|-{4,}|={4,})\s*$/;
const BIOME_DIFF_LINE_RE = /^\s*(?:>\s*)?(\d+)\s*[│|]\s*[+-]/;
const BIOME_POINTER_LINE_RE = /^\s*>\s*(\d+)\s*[│|]/;
const BIOME_CTX_LINE_RE = /^\s*(\d+)\s+\d+\s*[│|]/;
const BIOME_GUTTER_LINE_RE = /^\s*(?:>\s*)?(?:\d+\s*){0,2}[│|]/;
const BIOME_SUMMARY_RE = /^\s*(?:Checked\s+\d+\s+files?\b|Found\s+\d+\s+(?:error|warning)|check\s+[━═─⎯-]{3,})/;
const STANDALONE_PATH_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s:'"()[\]]+?\.[A-Za-z0-9]{1,8})\s*$/;
const ESLINT_ITEM_RE = /^\s+(\d+):(\d+)\s+(?:error|warning)\s+\S/i;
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
    /\berror\s+TS\d+:\s*[^\n]+/,
    /\.py:\d+(?::\d+)?:\s*(?:-\s*)?error:\s*[^\n]+/,
    /^\s*\d+:\d+\s+error\s+[^\n]+/i,
    /\.go:\d+(?::\d+)?:\s+[^\n]+/,
    /^\s*FAIL\s+\S+[^\n]*/,
    /^\s*!\s+[A-Z][^\n]+/,
];

const CALLER_REL_RANK = { calls: 0, references: 1, reexports: 2, implements: 3, extends: 4, imports: 5 };

function collectGraphRepoPaths(graph) {
    if (!graph) return null;
    if (graph._nodesByPath instanceof Map && graph._nodesByPath.size > 0) {
        return { set: graph._nodesByPath, list: [...graph._nodesByPath.keys()] };
    }
    if (Array.isArray(graph.nodes) && graph.nodes.length > 0) {
        const set = new Set();
        for (const n of graph.nodes) {
            if (n?.path) set.add(toPosixPath(String(n.path)).replace(/^\.\//, ""));
        }
        if (set.size > 0) return { set, list: [...set] };
    }
    return null;
}

function findUniqueSuffixPath(cleaned, repoPaths) {
    if (!repoPaths || !cleaned) return null;
    const suffix = `/${cleaned}`;
    let match = null;
    for (const p of repoPaths.list) {
        if (p === cleaned || p.endsWith(suffix)) {
            if (match && match !== p) return null;
            match = p;
        }
    }
    return match;
}

function normalizeFramePath(rawPath, absRoot, realRoot, repoPaths = null, absCwd = null) {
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
        if (absCwd && absCwd !== absRoot) {
            const fromCwd = resolve(absCwd, posixCand);
            const relFromRoot = relative(absRoot, fromCwd);
            if (!isOutsideRelativePath(relFromRoot)) {
                const normFromCwd = toPosixPath(relFromRoot).replace(/^\.\//, "");
                if (normFromCwd && (tryStatSync(fromCwd)?.isFile() || repoPaths?.set?.has(normFromCwd))) {
                    rel = normFromCwd;
                }
            }
        }
        if (!rel) {
            const cleaned = posixCand.replace(/^\.\//, "");
            if (
                !cleaned ||
                cleaned === "." ||
                cleaned === ".." ||
                cleaned.startsWith("../") ||
                cleaned.startsWith("..\\")
            )
                return null;
            const resolved = resolve(absRoot, cleaned);
            const checkedRel = relative(absRoot, resolved);
            if (isOutsideRelativePath(checkedRel)) return null;
            const normChecked = toPosixPath(checkedRel).replace(/^\.\//, "");
            const existsOnDisk = Boolean(tryStatSync(resolved)?.isFile());
            const exactInGraph = Boolean(repoPaths?.set?.has(normChecked));
            if (!existsOnDisk && !exactInGraph && repoPaths) {
                const suffixMatch = findUniqueSuffixPath(normChecked, repoPaths);
                if (suffixMatch) rel = suffixMatch;
            }
            if (!rel) {
                if (!FILE_EXT_RE.test(cleaned) && !existsOnDisk) return null;
                rel = checkedRel;
            }
        }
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
    m = PYTEST_SHORT_TB_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: null, fn: m[3]?.trim() || null, kind: "pyshort" }];
    m = RUST_ARROW_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "compiler" }];
    m = RUST_PANIC_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "rust_panic" }];
    m = GO_FRAME_RE.exec(line);
    if (m) return [{ rawPath: m[1], line: parseLineNum(m[2]), col: parseLineNum(m[3]), fn: null, kind: "go" }];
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

function flushPyBlock(state) {
    if (state.pyBlock && state.pyBlock.length > 0) {
        state.pyBlock.reverse();
        state.ordered.push(...state.pyBlock);
    }
    state.pyBlock = null;
}

function flushPyShortBlock(state) {
    if (state.pyShortBlock && state.pyShortBlock.length > 0) {
        state.pyShortBlock.reverse();
        state.ordered.push(...state.pyShortBlock);
    }
    state.pyShortBlock = null;
}

function flushBiome(state) {
    if (state.pendingBiome && !state.pendingBiome.emitted) {
        state.ordered.push({
            file: state.pendingBiome.file,
            line: state.pendingBiome.fallbackLine ?? 1,
            col: null,
            fn: null,
            raw: state.pendingBiome.raw,
        });
    }
    state.pendingBiome = null;
}

function flushAllPendingBlocks(state) {
    flushBiome(state);
    flushPyShortBlock(state);
    flushPyBlock(state);
}

function consumePendingBiomeLine(line, state) {
    if (!state.pendingBiome) return false;
    if (BIOME_SUMMARY_RE.test(line)) {
        flushBiome(state);
        return false;
    }
    const diffM = BIOME_DIFF_LINE_RE.exec(line) || BIOME_POINTER_LINE_RE.exec(line);
    if (diffM) {
        if (!state.pendingBiome.emitted) {
            const ln = parseLineNum(diffM[1]);
            if (ln) {
                state.ordered.push({ file: state.pendingBiome.file, line: ln, col: null, fn: null, raw: line.trim() });
                state.pendingBiome.emitted = true;
            }
        }
        return true;
    }
    const ctxM = BIOME_CTX_LINE_RE.exec(line);
    if (ctxM) {
        if (!state.pendingBiome.emitted && state.pendingBiome.fallbackLine === null) {
            state.pendingBiome.fallbackLine = parseLineNum(ctxM[1]);
        }
        return true;
    }
    return BIOME_GUTTER_LINE_RE.test(line);
}

function consumePendingStylishLine(line, state) {
    if (!state.pendingStylishFile) return false;
    const esM = ESLINT_ITEM_RE.exec(line);
    if (esM) {
        const ln = parseLineNum(esM[1]);
        if (!ln) return false;
        flushAllPendingBlocks(state);
        state.ordered.push({
            file: state.pendingStylishFile,
            line: ln,
            col: parseLineNum(esM[2]),
            fn: null,
            raw: line.trim(),
        });
        return true;
    }
    if (line.trim() && !/^\s+/.test(line)) {
        state.pendingStylishFile = null;
    }
    return false;
}

function handleNoFrameLine(line, state) {
    if (state.pyBlock && /^\S/.test(line)) flushPyBlock(state);
    if (state.pyShortBlock && /^\S/.test(line)) flushPyShortBlock(state);
    if (/^\s+/.test(line)) return;
    const pathM = STANDALONE_PATH_RE.exec(line);
    if (!pathM) return;
    const f = normalizeFramePath(pathM[1], state.absRoot, state.realRoot, state.repoPaths, state.absCwd);
    if (f && (state.repoPaths?.set?.has(f) || tryStatSync(resolve(state.absRoot, f))?.isFile())) {
        state.pendingStylishFile = f;
    }
}

function routeFrameEntry(kind, entry, state) {
    if (kind === "meta") {
        state.fallbackMeta.push(entry);
        return;
    }
    if (state.pyBlock && kind === "py") {
        state.pyBlock.push(entry);
        return;
    }
    if (state.pyShortBlock && kind === "pyshort") {
        state.pyShortBlock.push(entry);
        return;
    }
    flushAllPendingBlocks(state);
    state.ordered.push(entry);
}

function appendParsedCandidates(candidates, line, state) {
    const raw = line.trim();
    for (const parsed of candidates) {
        if (!parsed.line) continue;
        if (parsed.kind === "pyshort") {
            flushPyBlock(state);
            if (!state.pyShortBlock) state.pyShortBlock = [];
        }
        const file = normalizeFramePath(parsed.rawPath, state.absRoot, state.realRoot, state.repoPaths, state.absCwd);
        if (!file) continue;
        routeFrameEntry(
            parsed.kind,
            { file, line: parsed.line, col: parsed.col ?? null, fn: parsed.fn ?? null, raw },
            state,
        );
    }
}

function processFailureLine(line, state) {
    if (PY_TRACEBACK_HDR_RE.test(line)) {
        state.pendingStylishFile = null;
        flushAllPendingBlocks(state);
        state.pyBlock = [];
        return;
    }
    const biomeHdr = BIOME_HEADER_RE.exec(line);
    if (biomeHdr) {
        state.pendingStylishFile = null;
        flushAllPendingBlocks(state);
        const file = normalizeFramePath(biomeHdr[1], state.absRoot, state.realRoot, state.repoPaths, state.absCwd);
        if (file) {
            state.pendingBiome = { file, fallbackLine: null, emitted: false, raw: line.trim() };
        }
        return;
    }
    if (consumePendingBiomeLine(line, state)) return;
    if (consumePendingStylishLine(line, state)) return;
    const candidates = extractLineFrames(line);
    if (candidates.length === 0) {
        handleNoFrameLine(line, state);
        return;
    }
    appendParsedCandidates(candidates, line, state);
}

function dedupeFrames(ordered, fallbackMeta) {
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

export function extractFailureFrames(rawOutput, rootDir, { alreadyStripped = false, graph = null, cwd = null } = {}) {
    const clean = (alreadyStripped ? String(rawOutput ?? "") : stripAnsi(rawOutput)).replace(/\r\n/g, "\n");
    if (!clean.trim()) return [];
    const absRoot = rootDir ? resolve(rootDir) : process.cwd();
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const rawCwd = cwd ? resolve(cwd) : null;
    const absCwd = rawCwd && !isOutsideRelativePath(relative(absRoot, rawCwd)) ? rawCwd : null;
    const state = {
        absRoot,
        realRoot,
        absCwd,
        repoPaths: collectGraphRepoPaths(graph),
        ordered: [],
        fallbackMeta: [],
        pyBlock: null,
        pyShortBlock: null,
        pendingBiome: null,
        pendingStylishFile: null,
    };
    for (const line of clean.split("\n")) {
        processFailureLine(line, state);
    }
    flushAllPendingBlocks(state);
    return dedupeFrames(state.ordered, state.fallbackMeta);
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

const MAX_SYMBOL_BODY_LINES = 24;

function buildSymbolBodyLines(lines, line, symbol) {
    const sp = symbol ? parseNodeSpan(symbol) : null;
    if (!sp) return [];
    const symStart = Math.max(1, sp.start);
    const symEnd = Math.min(lines.length, sp.end);
    if (symStart > symEnd || line < symStart || line > symEnd) return [];
    const pushRange = (out, from, to) => {
        for (let ln = from; ln <= to; ln++) {
            out.push({ line: ln, text: lines[ln - 1] ?? "", isFailing: ln === line });
        }
    };
    const out = [];
    if (symEnd - symStart + 1 <= MAX_SYMBOL_BODY_LINES) {
        pushRange(out, symStart, symEnd);
        return out;
    }
    const sigEnd = Math.min(symStart + 2, symEnd);
    const winStart = Math.max(symStart, line - 4);
    const winEnd = Math.min(symEnd, line + 4);
    if (winStart <= sigEnd + 1) {
        pushRange(out, symStart, Math.max(sigEnd, winEnd));
        return out;
    }
    pushRange(out, symStart, sigEnd);
    out.push({ line: null, ellipsis: true, text: `... (${winStart - sigEnd - 1} lines omitted)`, isFailing: false });
    pushRange(out, winStart, winEnd);
    return out;
}

function readContextSnippet(absRoot, realRoot, relPath, line, contextLines, fileCache, symbol = null) {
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
    if (!lines || line < 1 || line > lines.length) return { snippet: "", snippetLines: [], symbolLines: [] };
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
    const symbolLines = buildSymbolBodyLines(lines, line, symbol);
    return { snippet, snippetLines, symbolLines };
}

function rankFailureFrames(allFrames) {
    const prod = [];
    const tests = [];
    for (const f of allFrames) {
        if (isTestPath(f.file)) tests.push(f);
        else prod.push(f);
    }
    if (prod.length === 0 || tests.length === 0) return allFrames;
    return [prod[0], tests[0], ...prod.slice(1), ...tests.slice(1)];
}

export function localizeFailureToSymbols(
    rootDir,
    graph,
    rawOutput,
    { maxFrames = 3, maxBytes = 1400, contextLines = 3, cwd = null } = {},
) {
    const absRoot = rootDir ? resolve(rootDir) : process.cwd();
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const cleanOutput = stripAnsi(rawOutput);
    const allFrames = extractFailureFrames(cleanOutput, absRoot, { alreadyStripped: true, graph, cwd });
    const rankedFrames = rankFailureFrames(allFrames);
    const errorSummary = extractErrorSummary(cleanOutput, { alreadyStripped: true });
    const cap = Math.max(1, Number(maxFrames) || 3);
    const budget = Math.max(120, Number(maxBytes) || 1400);
    const fileCache = new Map();

    const localizedFrames = [];
    for (const f of rankedFrames.slice(0, cap)) {
        const symbol = findEnclosingSymbol(graph, f.file, f.line);
        const callers = symbol
            ? collectTopCallers(graph, [symbol.id], symbol.id, 2)
            : collectTopCallers(graph, [f.file], f.file, 2);
        const { snippet, snippetLines, symbolLines } = readContextSnippet(
            absRoot,
            realRoot,
            f.file,
            f.line,
            contextLines,
            fileCache,
            symbol,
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
            symbolLines,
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
    if (snippetMode !== "bare" && Array.isArray(frame.callers) && frame.callers.length > 0) {
        const callerText = frame.callers
            .map((c) => `${c.name} (${c.path}:${c.line ? `L${c.line}` : c.span})`)
            .join(", ");
        lines.push(`  callers: ${callerText}`);
    }
    const sourceLines =
        snippetMode === "body" && Array.isArray(frame.symbolLines) && frame.symbolLines.length > 0
            ? frame.symbolLines
            : frame.snippetLines;
    if (snippetMode !== "none" && snippetMode !== "bare" && Array.isArray(sourceLines) && sourceLines.length > 0) {
        let chosen = sourceLines;
        if (snippetMode === "tight") {
            chosen = sourceLines.filter((s) => !s.ellipsis && Math.abs(s.line - frame.line) <= 1);
        } else if (snippetMode === "line") {
            chosen = sourceLines.filter((s) => s.isFailing);
        }
        const maxLn = chosen.reduce(
            (acc, s) => (typeof s.line === "number" && s.line > acc ? s.line : acc),
            frame.line,
        );
        const width = String(maxLn).length;
        for (const s of chosen) {
            if (s.ellipsis) {
                lines.push(`    ${" ".repeat(width)} | ${s.text}`);
                continue;
            }
            const text = s.text.length > 140 ? `${s.text.slice(0, 137)}...` : s.text;
            lines.push(`  ${s.isFailing ? ">" : " "} ${String(s.line).padStart(width, " ")} | ${text}`);
        }
    }
    return lines.join("\n");
}

export function formatLocalizedFailure(localized, opts = {}) {
    if (!localized || !Array.isArray(localized.frames) || localized.frames.length === 0) return "";
    const maxBytes = Math.max(80, Number(opts.maxBytes ?? localized.maxBytes ?? 1400) || 1400);
    const baseHeader = "[plexer root-cause]";
    let header = localized.errorSummary ? `${baseHeader} ${localized.errorSummary}` : baseHeader;
    const firstMinimalBytes = Buffer.byteLength(renderFrameBlock(localized.frames[0], 0, "bare"), "utf8");
    const maxHeaderBytes = maxBytes - firstMinimalBytes - 1;
    if (maxHeaderBytes < Buffer.byteLength(baseHeader, "utf8")) return "";
    if (Buffer.byteLength(header, "utf8") > maxHeaderBytes) {
        header = maxHeaderBytes <= 23 ? baseHeader : truncateUtf8Bytes(header, maxHeaderBytes, "...");
    }

    const parts = [header];
    let used = Buffer.byteLength(header, "utf8");
    let emitted = 0;

    for (let i = 0; i < localized.frames.length; i++) {
        const frame = localized.frames[i];
        const hasBody = Array.isArray(frame.symbolLines) && frame.symbolLines.length > 0;
        const modes =
            hasBody && (i === 0 || frame.symbolLines.length <= 16)
                ? ["body", "full", "tight", "line", "none", "bare"]
                : ["full", "tight", "line", "none", "bare"];
        let placed = false;
        for (const mode of modes) {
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

    if (emitted === 0) return "";

    const remaining = Math.max(0, (localized.totalFrames ?? localized.frames.length) - emitted);
    if (remaining > 0) {
        const note = `... (+${remaining} more frame${remaining === 1 ? "" : "s"})`;
        if (used + 1 + Buffer.byteLength(note, "utf8") <= maxBytes) parts.push(note);
    }

    const rendered = parts.join("\n");
    return Buffer.byteLength(rendered, "utf8") <= maxBytes ? rendered : truncateUtf8Bytes(rendered, maxBytes, "...");
}
