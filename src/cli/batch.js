/**
 * Batched CLI query runner (`plexer batch` / `plexer _batch`) with a shared ~9 KB water-fill cap.
 */
import { truncateFenceSafeBytes } from "../util/truncate.js";

export const BATCH_MAX_BYTES = 8800;
export const BATCH_SUBCOMMAND_ALIASES = {
    search: "grep", refs: "callers", deps: "callees", outline: "skeleton", symbols: "skeleton",
    tree: "map", ls: "map", files: "map", overview: "map", edit: "patch",
};
export const BATCHABLE_SUBCOMMANDS = new Set([
    "read", "view", "ask", "callers", "callees", "impact", "skeleton",
    "grep", "map", "blast", "diff", "dossier", "status", "patch", "edit", "rename", "move",
    "test", "pack", "diag", "health", "refactor", "trace",
]);
export const MUTATING_BATCH_OPS = new Set(["patch", "edit", "rename", "move", "refactor"]);
const ZERO_ARG_BATCH_SUBCOMMANDS = new Set(["map", "status", "dossier", "blast", "diff", "test", "diag"]);
const FLAG_OP_KEYS = ["read", "view", "grep", "skeleton", "callers", "ask", "blast"];
const IMPLICIT_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|luau?|pyi?|rs|go|rb|php|java|kt|swift|c|cc|cpp|h|hpp|cs|sh|bash|zsh|css|scss|less|html?|svelte|vue|astro|md|mdx|jsonc?|ya?ml|toml|sql|xml|svg)$/i;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;

function tryParseShorthandBatchItem(raw) {
    const s = String(raw ?? "").trim().replace(/^plexer\s+/, "");
    if (!s || s.startsWith("[") || s.startsWith("{") || s.startsWith("-")) return null;
    // Colon-prefixed op shorthand: "grep:UpperWalkCol", "callers:foo", "read:src/a.js:L1-L50"
    const colonIdx = s.indexOf(":");
    if (colonIdx > 0 && !/\s/.test(s.slice(0, colonIdx))) {
        const prefix = s.slice(0, colonIdx);
        const mapped = BATCH_SUBCOMMAND_ALIASES[prefix] ?? prefix;
        const rest = s.slice(colonIdx + 1).trim();
        if (BATCHABLE_SUBCOMMANDS.has(mapped) && rest) {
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
    if (BATCHABLE_SUBCOMMANDS.has(mapped)) {
        return mapped === argv[0] ? argv : [mapped, ...argv.slice(1)];
    }
    if (argv.length === 1) return tryParseShorthandBatchItem(argv[0]);
    return null;
}

export function tokenizeBatchSegment(segment, { preserveBackslashes = false } = {}) {
    const src = String(segment ?? "");
    const dqEscapes = preserveBackslashes ? '"\\' : '"\\$`';
    const tokens = [];
    let current = "", inToken = false, quote = null;
    for (let i = 0; i < src.length;) {
        const ch = src[i];
        if (quote === "'") {
            if (ch === "'") quote = null; else current += ch;
            inToken = true; i++; continue;
        }
        if (quote === '"') {
            if (ch === '"') { quote = null; i++; }
            else if (ch === "\\" && i + 1 < src.length && dqEscapes.includes(src[i + 1])) { current += src[i + 1]; i += 2; }
            else { current += ch; i++; }
            inToken = true; continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; inToken = true; i++; continue; }
        if (!preserveBackslashes && ch === "\\" && i + 1 < src.length) { current += src[i + 1]; inToken = true; i += 2; continue; }
        if (/\s/.test(ch)) {
            if (inToken) { tokens.push(current); current = ""; inToken = false; }
            i++; continue;
        }
        current += ch; inToken = true; i++;
    }
    if (inToken) tokens.push(current);
    return tokens;
}

function splitBatchLinesAndSegments(text) {
    const joined = String(text ?? "");
    const segments = [];
    let cur = "", quote = null;
    const flush = () => { const s = cur.trim().replace(/^plexer\s+/, ""); if (s) segments.push(s); cur = ""; };
    for (let i = 0; i < joined.length;) {
        const ch = joined[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < joined.length) { cur += ch + joined[i + 1]; i += 2; continue; }
            if (ch === quote) quote = null;
            cur += ch; i++; continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; cur += ch; i++; continue; }
        if (ch === "\\" && i + 1 < joined.length) { cur += ch + joined[i + 1]; i += 2; continue; }
        if (ch === "#" && cur.trim() === "") { while (i < joined.length && joined[i] !== "\n") i++; i++; continue; }
        if (ch === "\r" || ch === "\n") { flush(); i++; continue; }
        if (ch === ";" && joined[i + 1] === ";") { flush(); i += 2; continue; }
        cur += ch; i++;
    }
    flush();
    return segments;
}

const OBJ_BOOL_FLAGS = [
    ["full", "--full"], ["raw", "--raw"], ["fold", "--fold"], ["skeleton", "--skeleton"],
    ["callers", "--callers"], ["json", "--json"], ["fixed", "--fixed"],
    ["ignoreCase", "--ignore-case"], ["wordRegexp", "--word-regexp"],
    ["filesWithMatches", "--files-with-matches"], ["count", "--count"],
    ["links", "--links"], ["all", "--all"], ["dryRun", "--dry-run"], ["dry_run", "--dry-run"],
    ["friction", "--friction"], ["noRefresh", "--no-refresh"],
];
const OBJ_VAL_FLAGS = [
    ["limit", "--limit"], ["depth", "--depth"], ["direction", "--direction"],
    ["context", "-C"], ["beforeContext", "-B"], ["afterContext", "-A"],
    ["maxCount", "-m"], ["maxLines", "--max-lines"], ["maxBytes", "--max-bytes"],
    ["confidence", "--confidence"], ["ext", "--ext"], ["focus", "--focus"], ["lines", "--lines"],
];

function objectItemToArgv(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rawCmd = item.cmd ?? item.command ?? item.op ?? item.tool;
    if (!rawCmd) return null;
    const argv = [String(rawCmd).trim()];
    if (Array.isArray(item.args)) {
        for (const a of item.args) argv.push(String(a));
    } else if (item.oldName && item.newName) {
        argv.push(String(item.oldName), String(item.newName));
    } else if (item.src && item.dst) {
        argv.push(String(item.src), String(item.dst));
    } else {
        let targets = item.args ?? item.targets ?? item.target ?? item.spans ?? item.span
            ?? item.queries ?? item.query ?? item.patterns ?? item.pattern
            ?? item.symbols ?? item.symbol ?? item.files ?? item.file ?? item.path;
        if (typeof targets === "string" && (item.start != null || item.startLine != null)) {
            const s = Number(item.start ?? item.startLine), e = Number(item.end ?? item.endLine ?? s);
            if (Number.isInteger(s) && s >= 1) targets = `${targets}:L${s}-L${Math.max(s, e)}`;
        }
        if (Array.isArray(targets)) {
            for (const t of targets) if (t != null) argv.push(String(t));
        } else if (targets != null && targets !== "") {
            argv.push(String(targets));
        }
    }
    for (const [k, flag] of OBJ_BOOL_FLAGS) if (item[k] === true) argv.push(flag);
    if (item.source === false) argv.push("--no-source");
    for (const [k, flag] of OBJ_VAL_FLAGS) if (item[k] != null) argv.push(flag, String(item[k]));
    const scopeIn = item.in ?? (item.pattern && item.path ? item.path : undefined);
    if (scopeIn != null) for (const sc of (Array.isArray(scopeIn) ? scopeIn : [scopeIn])) if (sc) argv.push("--in", String(sc));
    return argv;
}

function normalizeDecodedList(parsed) {
    return parsed.map((item) => {
        if (Array.isArray(item)) return normalizeBatchArgv(item.map(String));
        if (item && typeof item === "object") return normalizeBatchArgv(objectItemToArgv(item));
        const raw = String(item ?? "").trim().replace(/^plexer\s+/, "");
        return tryParseShorthandBatchItem(raw) ?? normalizeBatchArgv(tokenizeBatchSegment(raw));
    }).filter(Boolean);
}

function tryParseJsonArray(text) {
    try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.commands ?? parsed.ops ?? parsed.batch)) {
            return parsed.commands ?? parsed.ops ?? parsed.batch;
        }
        return null;
    } catch { return null; }
}

function isStandaloneBatchSegment(seg) {
    const head = seg.split(/\s+/)[0];
    const mapped = BATCH_SUBCOMMAND_ALIASES[head] ?? head;
    if (BATCHABLE_SUBCOMMANDS.has(mapped) && (/\s/.test(seg) || ZERO_ARG_BATCH_SUBCOMMANDS.has(mapped))) return true;
    return Boolean(tryParseShorthandBatchItem(seg));
}

function isStandaloneBatchArgItem(item) {
    const s = String(item ?? "").trim().replace(/^plexer\s+/, "");
    if (!s || s.startsWith("[") || s.startsWith("{")) return false;
    const segs = splitBatchLinesAndSegments(s);
    return segs.length > 0 && segs.every(isStandaloneBatchSegment);
}

function decodeBatchSegmentTokens(seg) {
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
    return [];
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
            ...rawArgs.flatMap((item) => splitBatchLinesAndSegments(String(item ?? "")).flatMap(decodeBatchSegmentTokens)),
        ];
    }
    const rawStr = Array.isArray(rawArgs) ? rawArgs.join(" ").trim() : String(rawArgs ?? "").trim();
    const joined = rawStr || (typeof opts.stdinText === "string" ? opts.stdinText.trim() : "");
    if (!joined) return fromFlags;

    let decoded = null;
    if (!joined.includes(" ") && !joined.includes("\n")) {
        decoded = tryParseJsonArray(Buffer.from(joined, "base64url").toString("utf8"));
    }
    if (!decoded && (joined.startsWith("[") || joined.startsWith("{"))) {
        decoded = tryParseJsonArray(joined);
    }
    const rest = decoded
        ? normalizeDecodedList(decoded)
        : splitBatchLinesAndSegments(joined).flatMap(decodeBatchSegmentTokens);
    return [...fromFlags, ...rest];
}

export function poolBatchOutputs(blocks, maxBytes = BATCH_MAX_BYTES) {
    const clean = blocks.map((b) => String(b ?? "").trim()).filter(Boolean);
    if (clean.length === 0) return "";
    const full = `${clean.join("\n\n")}\n`;
    if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;

    const available = Math.max(512, maxBytes - (2 * Math.max(0, clean.length - 1) + 1));
    const lengths = clean.map((b) => Buffer.byteLength(b, "utf8"));
    const sorted = [...lengths].sort((a, b) => a - b);
    let remaining = available, waterCap = available;
    for (let i = 0; i < sorted.length; i++) {
        const share = Math.floor(remaining / (sorted.length - i));
        if (sorted[i] <= share) remaining -= sorted[i];
        else { waterCap = share; break; }
    }
    return `${clean.map((b, idx) => (lengths[idx] <= waterCap ? b : truncateFenceSafeBytes(b.trimEnd(), waterCap, {
        footer: "  … [truncated in batch — re-run standalone with --full if needed]", minKeepLines: 2, reserveBytes: 8,
    }))).join("\n\n")}\n`;
}
