/**
 * Batched CLI query runner (`plexer batch` / `plexer _batch`) with a shared ~9 KB water-fill cap.
 */
import { replacedCommand } from "../util/replaced.js";
import { BATCH_MAX_BYTES, poolTextBlocks } from "../util/truncate.js";

export const BATCH_READ_MAX_BYTES = 16000;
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
        for (let i = 1; i < argv.length; i++) {
            const tok = String(argv[i] ?? "");
            if (!tok) continue;
            if (tok === "--") {
                spansInCmd += argv.length - i - 1;
                break;
            }
            if (tok.startsWith("-")) {
                if (
                    /^(?:--limit|-n|--max-bytes|--focus|-f|--lines|-l|--start|--end|--query|--section|--dir|--session)$/.test(
                        tok,
                    )
                )
                    i++;
                continue;
            }
            spansInCmd++;
        }
        readSpansCount += Math.max(1, spansInCmd);
    }
    if (readSpansCount <= 0) return BATCH_MAX_BYTES;
    if (readSpansCount === 1) return 11200;
    if (readSpansCount === 2) return 13600;
    return BATCH_READ_MAX_BYTES;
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
    const annotated = clean.map((blk, i) => {
        if (counts[i] <= 1) return blk;
        const note = `\n[×${counts[i]} identical output]`;
        return Buffer.byteLength(blk + note, "utf8") <= Math.max(0, maxBytes - 1) ? `${blk}${note}` : blk;
    });
    const pooled = poolTextBlocks(annotated, maxBytes - 1, {
        footer: "… [truncated in batch, rerun separately with --full]",
    }).filter(Boolean);
    if (onTruncate && annotated.some((block, i) => block !== pooled[i])) onTruncate();
    return pooled.length ? `${pooled.join("\n\n")}\n` : "";
}
