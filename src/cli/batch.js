/**
 * Batched CLI query runner (`plexer batch` / `plexer _batch`) with a shared ~9 KB water-fill cap.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { replacedCommand } from "../util/replaced.js";
import { normalizeRelFile } from "../util/spans.js";
import { BATCH_MAX_BYTES, poolTextBlocks, truncateFenceSafeBytes, truncateUtf8Bytes } from "../util/truncate.js";

export const BATCH_READ_MAX_BYTES = 16000;
export const AGY_BATCH_MAX_BYTES = 9500;

const batchContextStorage = new AsyncLocalStorage();

export function runWithBatchContext(meta, fn) {
    return batchContextStorage.run(meta, fn);
}

export function getBatchContext() {
    return batchContextStorage.getStore() ?? null;
}
const BATCH_SUBCOMMAND_ALIASES = {
    search: "grep",
    refs: "callers",
    deps: "callees",
    tree: "map",
    ls: "map",
    files: "map",
    overview: "map",
    edit: "patch",
};
const BATCHABLE_SUBCOMMANDS = new Set([
    "read",
    "view",
    "callers",
    "callees",
    "impact",
    "grep",
    "map",
    "blast",
    "diff",
    "status",
    "patch",
    "edit",
    "rename",
    "move",
    "test",
    "exec",
    "explore",
    "diag",
    "health",
    "refactor",
]);
/** A replaced name runs too: it prints what to use instead, and the other commands still answer. */
const isBatchable = (name) => BATCHABLE_SUBCOMMANDS.has(name) || replacedCommand(name) !== null;
export const MUTATING_BATCH_OPS = new Set(["patch", "edit", "rename", "move", "refactor"]);
export const isMutatingBatchSub = (sub) =>
    MUTATING_BATCH_OPS.has(sub) || sub === "health" || sub === "test" || sub === "exec";
const ZERO_ARG_BATCH_SUBCOMMANDS = new Set(["map", "status", "blast", "diff", "test", "diag"]);
const FLAG_OP_KEYS = ["read", "view", "grep", "callers", "blast"];
const IMPLICIT_FILE_EXT_RE =
    /\.(?:[cm]?[jt]sx?|luau?|pyi?|rs|go|rb|php|java|kt|swift|c|cc|cpp|h|hpp|cs|sh|bash|zsh|css|scss|less|html?|svelte|vue|astro|md|mdx|jsonc?|ya?ml|toml|sql|xml|svg)$/i;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;

function tryParseShorthandBatchItem(raw) {
    const s = String(raw ?? "")
        .trim()
        .replace(/^plexer\s+/, "");
    if (!s || s.startsWith("[") || s.startsWith("{") || s.startsWith("-")) return null;
    // Colon-prefixed op shorthand: "grep:UpperWalkCol", "callers:foo", "read:src/a.js:L1-L50"
    const colonIdx = s.indexOf(":");
    if (colonIdx > 0 && !/\s/.test(s.slice(0, colonIdx))) {
        const prefix = s.slice(0, colonIdx);
        const mapped = BATCH_SUBCOMMAND_ALIASES[prefix] ?? prefix;
        const rest = s.slice(colonIdx + 1).trim();
        if (isBatchable(mapped) && rest) {
            const preserveBackslashes = mapped === "grep" || WIN_DRIVE_PREFIX_RE.test(rest);
            return normalizeBatchArgv([mapped, ...tokenizeBatchSegment(rest, { preserveBackslashes })]);
        }
    }
    // Bare file:span, file:symbol, or file path -> implicit `read`
    if (!/\s/.test(s)) {
        const spanColonIdx = WIN_DRIVE_PREFIX_RE.test(s) ? s.indexOf(":", 2) : colonIdx;
        const headPath = spanColonIdx > 0 ? s.slice(0, spanColonIdx) : s;
        const looksLikePath = headPath.includes("/") || headPath.includes("\\") || IMPLICIT_FILE_EXT_RE.test(headPath);
        if (looksLikePath && (spanColonIdx > 0 || IMPLICIT_FILE_EXT_RE.test(s))) {
            return ["read", s];
        }
    }
    return null;
}

function normalizeBatchArgv(argv) {
    if (!Array.isArray(argv) || argv.length === 0) return null;
    const mapped = BATCH_SUBCOMMAND_ALIASES[argv[0]] ?? argv[0];
    if (isBatchable(mapped)) {
        return mapped === argv[0] ? argv : [mapped, ...argv.slice(1)];
    }
    if (argv.length === 1) return tryParseShorthandBatchItem(argv[0]);
    return null;
}

function tokenizeBatchSegment(segment, { preserveBackslashes = false } = {}) {
    const src = String(segment ?? "");
    const dqEscapes = preserveBackslashes ? '"\\' : '"\\$`';
    const tokens = [];
    let current = "",
        inToken = false,
        quote = null;
    for (let i = 0; i < src.length; ) {
        const ch = src[i];
        if (quote === "'") {
            if (ch === "'") quote = null;
            else current += ch;
            inToken = true;
            i++;
            continue;
        }
        if (quote === '"') {
            if (ch === '"') {
                quote = null;
                i++;
            } else if (ch === "\\" && i + 1 < src.length && dqEscapes.includes(src[i + 1])) {
                current += src[i + 1];
                i += 2;
            } else {
                current += ch;
                i++;
            }
            inToken = true;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            inToken = true;
            i++;
            continue;
        }
        if (!preserveBackslashes && ch === "\\" && i + 1 < src.length) {
            current += src[i + 1];
            inToken = true;
            i += 2;
            continue;
        }
        if (/\s/.test(ch)) {
            if (inToken) {
                tokens.push(current);
                current = "";
                inToken = false;
            }
            i++;
            continue;
        }
        current += ch;
        inToken = true;
        i++;
    }
    if (inToken) tokens.push(current);
    return tokens;
}

function splitBatchLinesAndSegments(text) {
    const joined = String(text ?? "");
    const segments = [];
    let cur = "",
        quote = null;
    const flush = () => {
        const s = cur.trim().replace(/^plexer\s+/, "");
        if (s) segments.push(s);
        cur = "";
    };
    for (let i = 0; i < joined.length; ) {
        const ch = joined[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < joined.length) {
                cur += ch + joined[i + 1];
                i += 2;
                continue;
            }
            if (ch === quote) quote = null;
            cur += ch;
            i++;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            cur += ch;
            i++;
            continue;
        }
        if (ch === "\\" && i + 1 < joined.length) {
            cur += ch + joined[i + 1];
            i += 2;
            continue;
        }
        if (ch === "#" && cur.trim() === "") {
            while (i < joined.length && joined[i] !== "\n") i++;
            i++;
            continue;
        }
        if (ch === "\r" || ch === "\n") {
            flush();
            i++;
            continue;
        }
        if (ch === ";" && joined[i + 1] === ";") {
            flush();
            i += 2;
            continue;
        }
        cur += ch;
        i++;
    }
    flush();
    return segments;
}

const OBJ_BOOL_FLAGS = [
    ["full", "--full"],
    ["raw", "--raw"],
    ["fold", "--fold"],
    ["skeleton", "--skeleton"],
    ["callers", "--callers"],
    ["json", "--json"],
    ["fixed", "--fixed"],
    ["ignoreCase", "--ignore-case"],
    ["wordRegexp", "--word-regexp"],
    ["filesWithMatches", "--files-with-matches"],
    ["count", "--count"],
    ["links", "--links"],
    ["all", "--all"],
    ["verbose", "--verbose"],
    ["bail", "--bail"],
    ["dryRun", "--dry-run"],
    ["dry_run", "--dry-run"],
    ["friction", "--friction"],
    ["noRefresh", "--no-refresh"],
];
const OBJ_VAL_FLAGS = [
    ["limit", "--limit"],
    ["depth", "--depth"],
    ["direction", "--direction"],
    ["context", "-C"],
    ["beforeContext", "-B"],
    ["afterContext", "-A"],
    ["maxCount", "-m"],
    ["maxLines", "--max-lines"],
    ["maxBytes", "--max-bytes"],
    ["confidence", "--confidence"],
    ["ext", "--ext"],
    ["focus", "--focus"],
    ["lines", "--lines"],
    ["budget", "--budget"],
    ["filter", "--filter"],
    ["grep", "--grep"],
    ["base", "--base"],
    ["timeout", "--timeout"],
];

function tryParseJsonList(text, extraKeys = []) {
    try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const key of [...extraKeys, "commands", "ops", "batch"]) {
                if (Array.isArray(parsed[key])) return parsed[key];
            }
        }
        return null;
    } catch {
        return null;
    }
}

function execObjectItemToArgv(item) {
    const argv = ["exec"];
    if (item.raw === true) argv.push("--raw");
    if (item.cache === false || item.noCache === true || item.no_cache === true) argv.push("--no-cache");
    if (item.maxBytes != null || item.max_bytes != null)
        argv.push("--max-bytes", String(item.maxBytes ?? item.max_bytes));
    const sh = item.sh ?? item.cmd ?? item.command;
    if (typeof sh === "string" && sh.trim()) argv.push("--sh", sh);
    else if (Array.isArray(item.args) && item.args.length) argv.push("--", ...item.args.map(String));
    else return null;
    return argv;
}

function appendObjectTargets(argv, item) {
    if (Array.isArray(item.args)) {
        for (const a of item.args) argv.push(String(a));
        return;
    }
    if (item.oldName && item.newName) {
        argv.push(String(item.oldName), String(item.newName));
        return;
    }
    if (item.src && item.dst) {
        argv.push(String(item.src), String(item.dst));
        return;
    }
    let targets =
        item.targets ??
        item.target ??
        item.spans ??
        item.span ??
        item.queries ??
        item.query ??
        item.patterns ??
        item.pattern ??
        item.symbols ??
        item.symbol ??
        item.files ??
        item.file ??
        item.path;
    if (
        typeof targets === "string" &&
        (item.start != null || item.startLine != null || item.end != null || item.endLine != null)
    ) {
        const hasStart = item.start != null || item.startLine != null;
        const s = hasStart ? Number(item.start ?? item.startLine) : 1;
        const e = item.end != null || item.endLine != null ? Number(item.end ?? item.endLine) : s;
        if (Number.isInteger(s) && s >= 1 && Number.isInteger(e) && e >= 1) {
            targets = `${targets}:L${s}-L${Math.max(s, e)}`;
        }
    }
    if (Array.isArray(targets)) {
        for (const t of targets) if (t != null) argv.push(String(t));
    } else if (targets != null && targets !== "") {
        argv.push(String(targets));
    }
}

function appendObjectFlags(argv, item) {
    for (const [k, flag] of OBJ_BOOL_FLAGS) if (item[k] === true) argv.push(flag);
    if (item.source === false) argv.push("--no-source");
    for (const [k, flag] of OBJ_VAL_FLAGS) {
        if (item[k] == null) continue;
        const vals = Array.isArray(item[k]) ? item[k] : [item[k]];
        for (const val of vals) if (val != null && val !== "") argv.push(flag, String(val));
    }
    if (Array.isArray(item.targets ?? item.files ?? item.spans)) {
        const startVal = item.start ?? item.startLine;
        const endVal = item.end ?? item.endLine;
        if (startVal != null) argv.push("--start", String(startVal));
        if (endVal != null) argv.push("--end", String(endVal));
    }
    const scopeIn = item.in ?? (item.pattern && item.path ? item.path : undefined);
    if (scopeIn != null) {
        for (const sc of Array.isArray(scopeIn) ? scopeIn : [scopeIn]) if (sc) argv.push("--in", String(sc));
    }
    const extraRunnerArgs = item.runnerArgs ?? item.runner_args ?? item.extraArgs;
    if (Array.isArray(extraRunnerArgs) && extraRunnerArgs.length > 0) {
        argv.push("--", ...extraRunnerArgs.map(String));
    }
}

function objectItemToArgv(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (String(item.op ?? item.tool ?? "").trim() === "exec") return execObjectItemToArgv(item);
    const rawCmd = item.cmd ?? item.command ?? item.op ?? item.tool;
    if (!rawCmd) return null;
    const argv = [String(rawCmd).trim()];
    appendObjectTargets(argv, item);
    appendObjectFlags(argv, item);
    return argv;
}

function normalizeDecodedList(parsed) {
    const commands = parsed.map((entry) => {
        const isExecObj = entry && typeof entry === "object" && String(entry.op ?? entry.tool ?? "").trim() === "exec";
        const isWholeCommand = !isExecObj && (Array.isArray(entry?.cmd) || /\s/.test(entry?.cmd ?? ""));
        const item = isWholeCommand && entry.after === undefined && entry.on === undefined ? entry.cmd : entry;
        if (Array.isArray(item)) return normalizeBatchArgv(item.map(String));
        if (item?.after !== undefined || item?.on !== undefined)
            throw new Error("a command cannot wait for another one here: run them one after another");
        if (item && typeof item === "object") return normalizeBatchArgv(objectItemToArgv(item));
        const raw = String(item ?? "")
            .trim()
            .replace(/^plexer\s+/, "");
        return tryParseShorthandBatchItem(raw) ?? normalizeBatchArgv(tokenizeBatchSegment(raw));
    });
    const invalid = commands.indexOf(null);
    if (invalid >= 0) throw new Error(`invalid or unsupported command at item ${invalid + 1}`);
    return commands;
}

function isStandaloneBatchSegment(seg) {
    const head = seg.split(/\s+/)[0];
    const mapped = BATCH_SUBCOMMAND_ALIASES[head] ?? head;
    if (isBatchable(mapped) && (/\s/.test(seg) || ZERO_ARG_BATCH_SUBCOMMANDS.has(mapped) || replacedCommand(mapped)))
        return true;
    return Boolean(tryParseShorthandBatchItem(seg));
}

function isStandaloneBatchArgItem(item) {
    const s = String(item ?? "")
        .trim()
        .replace(/^plexer\s+/, "");
    if (!s || s.startsWith("[") || s.startsWith("{")) return false;
    const segs = splitBatchLinesAndSegments(s);
    return segs.length > 0 && segs.every(isStandaloneBatchSegment);
}

function decodeBatchSegmentTokens(seg, index) {
    const shorthand = tryParseShorthandBatchItem(seg);
    if (shorthand) return [shorthand];
    const toks = tokenizeBatchSegment(seg);
    const direct = normalizeBatchArgv(toks);
    if (direct) return [direct];
    // Support space-separated bare file:span or cmd:arg shorthand tokens in one line
    if (toks.length >= 1) {
        const mapped = toks.map(tryParseShorthandBatchItem);
        if (mapped.every(Boolean)) return mapped;
    }
    throw new Error(`invalid or unsupported command at segment ${index + 1}`);
}

export function decodeBatchPayload(rawArgs, opts = {}) {
    const fromFlags = [];
    for (const op of FLAG_OP_KEYS) {
        const vals = opts[op];
        if (!Array.isArray(vals)) continue;
        for (const val of vals) {
            const toks = tokenizeBatchSegment(String(val ?? ""));
            const norm = normalizeBatchArgv([op, ...toks]);
            if (norm) fromFlags.push(norm);
        }
    }
    if (Array.isArray(opts.files)) {
        for (const val of opts.files) {
            for (const tok of tokenizeBatchSegment(String(val ?? ""))) {
                if (tok) fromFlags.push(["read", tok]);
            }
        }
    }
    if (Array.isArray(rawArgs) && rawArgs.length >= 1 && rawArgs.every(isStandaloneBatchArgItem)) {
        return [
            ...fromFlags,
            ...rawArgs.flatMap((item) =>
                splitBatchLinesAndSegments(String(item ?? "")).flatMap(decodeBatchSegmentTokens),
            ),
        ];
    }
    const rawStr = Array.isArray(rawArgs) ? rawArgs.join(" ").trim() : String(rawArgs ?? "").trim();
    const joined = rawStr || (typeof opts.stdinText === "string" ? opts.stdinText.trim() : "");
    if (!joined) return fromFlags;

    let decoded = null;
    if (!joined.includes(" ") && !joined.includes("\n")) {
        decoded = tryParseJsonList(Buffer.from(joined, "base64url").toString("utf8"));
    }
    if (!decoded && (joined.startsWith("[") || joined.startsWith("{"))) {
        decoded = tryParseJsonList(joined);
        if (!decoded) throw new Error("expected a JSON array of commands or an object with commands, ops or batch");
    }
    const rest = decoded
        ? normalizeDecodedList(decoded)
        : splitBatchLinesAndSegments(joined).flatMap(decodeBatchSegmentTokens);
    return [...fromFlags, ...rest];
}

export function adaptiveBatchMaxBytes(commands, { antigravityPipeCap = false } = {}) {
    if (antigravityPipeCap || !Array.isArray(commands) || commands.length === 0) return BATCH_MAX_BYTES;
    let readSpansCount = 0;
    for (const argv of commands) {
        const sub = argv?.[0];
        if (sub !== "read" && sub !== "view") continue;
        let spansInCmd = 0;
        let isCompactStructuralRead = false;
        for (let i = 1; i < argv.length; i++) {
            const tok = String(argv[i] ?? "");
            if (!tok) continue;
            if (tok === "--") {
                spansInCmd += argv.length - i - 1;
                break;
            }
            if (
                tok === "--skeleton" ||
                tok === "--fold" ||
                tok === "--focus" ||
                tok === "-f" ||
                tok.startsWith("--focus=")
            ) {
                isCompactStructuralRead = true;
                if (tok === "--focus" || tok === "-f") i++;
                continue;
            }
            if (tok.startsWith("-")) {
                if (/^(?:--limit|-n|--max-bytes|--lines|-l|--start|--end|--query|--section|--dir|--session)$/.test(tok))
                    i++;
                continue;
            }
            spansInCmd++;
        }
        if (isCompactStructuralRead) continue;
        readSpansCount += Math.max(1, spansInCmd);
    }
    if (readSpansCount <= 0) return BATCH_MAX_BYTES;
    if (readSpansCount === 1) return 11200;
    if (readSpansCount === 2) return 13600;
    return BATCH_READ_MAX_BYTES;
}

const FOLD_LINE_RE = /^([ \t]*)(?:\/\/\s*)?L(\d+)-L(\d+)\s+.*\/\/\s*\[folded\s+(\d+)L\]/;
const CODE_LINE_RE = /^\d+(?:#[0-9a-f]{2})?(?:: |\| )/;
const READ_HEADER_RE = /^([^\s:`]+):L(\d+)-L(\d+) \(of \d+ lines\)/;
const READ_HEADER_MULTILINE_RE = /^([^\s:`]+):L(\d+)-L(\d+) \(of \d+ lines\)/m;
const SURVIVING_SPAN_HEADER_RE = /^(?:.* — )?([^\s:`]+):L\d+(?:-L?\d+)?(?:\s|$)/;
const SURVIVING_FOLD_HEADER_RE = /^([^\s:`(]+) \(\d+L · AST-folded\b/;
const NUMBERED_SOURCE_LINE_RE = /^(\d+)(?:#[0-9a-f]{2})?(?:: |\| )/;
const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const DEFAULT_BATCH_TRUNC_FOOTER = "… [truncated in batch, rerun separately with --full]";

function addSurvivingLine(lineSets, file, ln) {
    const lm = NUMBERED_SOURCE_LINE_RE.exec(ln);
    if (!lm) return;
    const num = Number(lm[1]);
    if (!Number.isInteger(num) || num < 1) return;
    let set = lineSets.get(file);
    if (!set) {
        set = new Set();
        lineSets.set(file, set);
    }
    set.add(num);
}

function mergeLineNumberSet(nums) {
    const sorted = [...nums].sort((a, b) => a - b);
    const intervals = [];
    for (const n of sorted) {
        const prev = intervals[intervals.length - 1];
        if (prev && n <= prev[1] + 1) prev[1] = n;
        else intervals.push([n, n]);
    }
    return intervals;
}

/**
 * Extracts exact surviving `[start, end]` line intervals per file from fenced read/folded/explore blocks
 * in a final pooled batch output string, so untruncated siblings keep full spans and truncated blocks
 * commit only their surviving `Lstart..Lcutoff` prefix.
 */
export function extractSurvivingReadSpans(text) {
    const lineSets = new Map();
    const state = { file: null, awaitingFence: false, inFence: false, fenceChar: null, fenceLen: 0 };
    const reset = () => {
        state.file = null;
        state.awaitingFence = false;
        state.inFence = false;
        state.fenceChar = null;
        state.fenceLen = 0;
    };

    for (const ln of String(text ?? "").split("\n")) {
        if (state.inFence) {
            const fm = FENCE_LINE_RE.exec(ln);
            const isClose =
                fm && fm[1][0] === state.fenceChar && fm[1].length >= state.fenceLen && /^[ \t]*\r?$/.test(fm[2]);
            if (isClose) reset();
            else if (state.file) addSurvivingLine(lineSets, state.file, ln);
            continue;
        }
        const hm = SURVIVING_SPAN_HEADER_RE.exec(ln) ?? SURVIVING_FOLD_HEADER_RE.exec(ln);
        if (hm) {
            const file = normalizeRelFile(hm[1]);
            if (file) {
                state.file = file;
                state.awaitingFence = true;
                continue;
            }
        }
        if (state.awaitingFence) {
            if (ln.startsWith("callers: ")) continue;
            const fm = FENCE_LINE_RE.exec(ln);
            if (fm && (fm[1][0] !== "`" || !fm[2].includes("`"))) {
                state.inFence = true;
                state.awaitingFence = false;
                state.fenceChar = fm[1][0];
                state.fenceLen = fm[1].length;
            } else if (ln.trim()) {
                reset();
            }
            continue;
        }
        if (ln.trim()) state.file = null;
    }

    const spansByFile = {};
    for (const [file, nums] of lineSets) {
        const intervals = mergeLineNumberSet(nums);
        if (intervals.length) spansByFile[file] = intervals;
    }
    return spansByFile;
}

function compactFoldedBlockText(block, targetBytes) {
    if (!block.includes("// [folded ") || Buffer.byteLength(block, "utf8") <= targetBytes) return block;
    const lines = block.split("\n");
    const anchored = new Set();
    for (let i = 0; i < lines.length; i++) {
        if (CODE_LINE_RE.test(lines[i])) {
            for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 2); k++) anchored.add(k);
        }
    }
    const collapseWithWindow = (minRun, respectAnchor) => {
        const out = [];
        let run = [];
        const flush = () => {
            if (run.length >= minRun) {
                const start = run[0].s;
                const end = run[run.length - 1].e;
                out.push(
                    `${run[0].indent}// L${start}-L${end}  [${run.length} symbols folded, ${Math.max(1, end - start + 1)}L]`,
                );
            } else {
                for (const r of run) out.push(r.line);
            }
            run = [];
        };
        for (let i = 0; i < lines.length; i++) {
            const m = !respectAnchor || !anchored.has(i) ? FOLD_LINE_RE.exec(lines[i]) : null;
            if (!m) {
                flush();
                out.push(lines[i]);
                continue;
            }
            const entry = { indent: m[1], s: Number(m[2]), e: Number(m[3]), line: lines[i] };
            if (run.length > 0 && run[0].indent !== entry.indent) flush();
            run.push(entry);
        }
        flush();
        return out.join("\n");
    };
    const gentle = collapseWithWindow(3, true);
    if (Buffer.byteLength(gentle, "utf8") <= targetBytes) return gentle;
    const tight = collapseWithWindow(2, false);
    return Buffer.byteLength(tight, "utf8") < Buffer.byteLength(gentle, "utf8") ? tight : gentle;
}

function waterFillShare(lengths, budget) {
    let remaining = budget;
    const sorted = [...lengths].sort((a, b) => a - b);
    let share = 0;
    for (let i = 0; i < sorted.length; i++) {
        share = Math.floor(remaining / (sorted.length - i));
        if (sorted[i] > share) break;
        remaining -= sorted[i];
    }
    return share;
}

function lastReadCursor(text) {
    let file = null;
    let origEnd = 0;
    let lastLine = 0;
    let awaitingFence = false;
    let inReadFence = false;
    let openFenceChar = null;
    let openFenceLen = 0;
    const reset = () => {
        file = null;
        origEnd = 0;
        lastLine = 0;
        awaitingFence = false;
        inReadFence = false;
        openFenceChar = null;
        openFenceLen = 0;
    };
    for (const ln of text.split("\n")) {
        if (inReadFence) {
            const fm = FENCE_LINE_RE.exec(ln);
            if (fm && fm[1][0] === openFenceChar && fm[1].length >= openFenceLen && /^[ \t]*\r?$/.test(fm[2])) {
                inReadFence = false;
                openFenceChar = null;
                openFenceLen = 0;
                continue;
            }
            const lm = NUMBERED_SOURCE_LINE_RE.exec(ln);
            if (lm) lastLine = Number(lm[1]);
            continue;
        }
        const hm = READ_HEADER_RE.exec(ln);
        if (hm) {
            file = hm[1];
            origEnd = Number(hm[3]);
            lastLine = 0;
            awaitingFence = true;
            continue;
        }
        if (awaitingFence) {
            if (ln.startsWith("callers: ")) continue;
            const fm = FENCE_LINE_RE.exec(ln);
            if (fm && (fm[1][0] !== "`" || !fm[2].includes("`"))) {
                inReadFence = true;
                awaitingFence = false;
                openFenceChar = fm[1][0];
                openFenceLen = fm[1].length;
                continue;
            }
            if (ln.trim()) reset();
            continue;
        }
        const trimmed = ln.trim();
        if (!trimmed || trimmed.startsWith("… [truncated in batch") || trimmed.startsWith("↳ continues:")) continue;
        reset();
    }
    return { file, origEnd, lastLine };
}

function truncateBatchBlockSmart(block, share) {
    const provisional = truncateFenceSafeBytes(block, share, { footer: DEFAULT_BATCH_TRUNC_FOOTER, minKeepLines: 2 });
    const est = lastReadCursor(provisional);
    if (!est.file || !(est.lastLine > 0 && est.lastLine < est.origEnd)) return provisional;
    const buildSmart = (file, origEnd, cutoff) => {
        if (!file || !(cutoff > 0 && cutoff < origEnd)) return null;
        const footer = `… [truncated in batch at L${cutoff}; next: \`plexer read ${file}:L${cutoff + 1}-L${origEnd}\`]`;
        if (Buffer.byteLength(footer, "utf8") + 1 > share / 2) return null;
        const cut = truncateFenceSafeBytes(block, share, { footer, minKeepLines: 2 });
        return Buffer.byteLength(cut, "utf8") <= share ? cut : null;
    };
    const firstTry = buildSmart(est.file, est.origEnd, est.lastLine);
    if (!firstTry) return provisional;
    const actual = lastReadCursor(firstTry);
    if (actual.file === est.file && actual.lastLine === est.lastLine) return firstTry;
    if (actual.file && actual.lastLine > 0 && actual.lastLine < actual.origEnd) {
        const exact = buildSmart(actual.file, actual.origEnd, actual.lastLine);
        if (exact) {
            const verify = lastReadCursor(exact);
            if (verify.file === actual.file && verify.lastLine === actual.lastLine) return exact;
        }
    }
    return provisional;
}

export function poolBatchOutputs(blocks, maxBytes = BATCH_MAX_BYTES, onTruncate) {
    const raw = blocks.map((b) => String(b ?? "").trim()).filter(Boolean);
    const seenIndex = new Map();
    const counts = [];
    const clean = [];
    for (const blk of raw) {
        if (!blk.startsWith("✗ ") && seenIndex.has(blk)) {
            counts[seenIndex.get(blk)] += 1;
            continue;
        }
        seenIndex.set(blk, clean.length);
        counts.push(1);
        clean.push(blk);
    }
    const bodyLimit = Math.max(0, maxBytes - 1);
    const annotated = clean.map((blk, i) => {
        if (counts[i] <= 1) return blk;
        const note = `\n[×${counts[i]} identical output]`;
        return Buffer.byteLength(blk + note, "utf8") <= bodyLimit ? `${blk}${note}` : blk;
    });
    if (!annotated.length) return "";
    const sepBytes = 2 * Math.max(0, annotated.length - 1);
    const initLengths = annotated.map((b) => Buffer.byteLength(b, "utf8"));
    const totalBytes = initLengths.reduce((acc, n) => acc + n, 0) + sepBytes;
    if (totalBytes <= bodyLimit) return `${annotated.join("\n\n")}\n`;

    // Pre-pass: compact long runs of unfocused folded lines in oversized AST-folded blocks before hard truncation.
    const initShare = Math.max(256, waterFillShare(initLengths, bodyLimit - sepBytes));
    const compacted = annotated.map((blk, i) =>
        initLengths[i] > initShare ? compactFoldedBlockText(blk, initShare) : blk,
    );
    const lengths = compacted.map((b) => Buffer.byteLength(b, "utf8"));
    const compactedTotal = lengths.reduce((acc, n) => acc + n, 0) + sepBytes;
    if (compactedTotal <= bodyLimit) return `${compacted.join("\n\n")}\n`;

    // Water-fill fairness: preserve compact sibling grep/callers/seen blocks and truncate oversized blocks smartly.
    const share = waterFillShare(lengths, bodyLimit - sepBytes);
    let pooled;
    if (share < 1) {
        pooled = [truncateUtf8Bytes(DEFAULT_BATCH_TRUNC_FOOTER, bodyLimit)].filter(Boolean);
    } else if (compacted.some((b, i) => lengths[i] > share && READ_HEADER_MULTILINE_RE.test(b))) {
        pooled = compacted
            .map((blk, i) => (lengths[i] <= share ? blk : truncateBatchBlockSmart(blk, share)))
            .filter(Boolean);
    } else {
        pooled = poolTextBlocks(compacted, bodyLimit, { footer: DEFAULT_BATCH_TRUNC_FOOTER }).filter(Boolean);
    }
    const out = pooled.length ? `${pooled.join("\n\n")}\n` : "";
    if (onTruncate && (pooled.length !== compacted.length || compacted.some((block, i) => block !== pooled[i])))
        onTruncate(out);
    return out;
}
