/**
 * Compact Diagnostics Formatters for `plexer diag` and `PostToolUse` (`src/lsp/format.js`).
 * Zero external dependencies. Strict UTF-8 byte budgets and zero-noise when clean.
 */

import { createHash } from "node:crypto";

const SEVERITY_RANK = Object.freeze({
    error: 0,
    warning: 1,
    info: 2,
});

// Low-signal stylistic/unused warning codes & messages suppressed from PostToolUse inline nudges
const LOW_SIGNAL_WARNING_CODE_RE =
    /^(?:TS6133|TS6196|TS6192|LocalUnused|ImportUnused|FunctionUnused|SameLineStatement|MultiLineStatement|reportUnusedVariable|reportUnusedImport|reportUnusedFunction|dead_code|unused_variables|unused_imports|unused_mut)$/i;
const LOW_SIGNAL_WARNING_MSG_RE =
    /\b(?:is declared but its value is never read|is defined but never used|is never used|never read|unused import|unused variable)\b/i;
const NEGATIVE_TEST_FIXTURE_RE =
    /(?:^|\/)(?:(?:tests?|__tests__|specs?)\/(?:[^/]+\/)*(?:types?\/fail|fail|invalid)|types?\/fail|fixtures?|__fixtures__)\/|\.fail\.[^/]+$/i;
const ROBLOX_AMBIENT_GLOBAL_FP_RE =
    /Unknown global '(?:game|workspace|script|Instance|Enum|Vector3|Vector2|CFrame|UDim2|UDim|Color3|BrickColor|task|typeof|tick|wait|spawn|delay|warn|shared|_G|Rect|NumberRange|NumberSequence|ColorSequence|TweenInfo|RaycastParams|OverlapParams|PhysicalProperties|Font|Buffer)'/i;

export function isNegativeTestFixturePath(relFile) {
    if (!relFile) return false;
    return NEGATIVE_TEST_FIXTURE_RE.test(normalizePathForMatch(relFile));
}

function isKnownRobloxGlobalFp(diag, relFile = "") {
    if (!diag) return false;
    const src = String(diag.source || "").toLowerCase();
    const file = String(diag.file || relFile || "");
    if (src && src !== "luau-lsp" && src !== "luau" && !/\.luau?$/i.test(file)) return false;
    if (!src && file && !/\.luau?$/i.test(file)) return false;
    const msg = String(diag.message || "");
    return ROBLOX_AMBIENT_GLOBAL_FP_RE.test(msg);
}

export function diagnosticFingerprint(diag) {
    const code = String(diag?.code ?? "").trim();
    const msg = String(diag?.message ?? "")
        .replace(/\s+/g, " ")
        .trim();
    return createHash("sha256").update(`${code}|${msg}`).digest("hex").slice(0, 16);
}

/**
 * Filter LSP diagnostics down to newly introduced / edited-span issues with 0% Roblox/fixture FPs.
 */
export function filterDeltaDiagnostics(
    afterDiags,
    { beforeFingerprints = null, touchedLines = null, relFile = "" } = {},
) {
    const list = Array.isArray(afterDiags) ? afterDiags : [];
    if (list.length === 0 || isNegativeTestFixturePath(relFile)) return [];
    const target = relFile ? normalizePathForMatch(relFile) : "";
    const highSignal = list.filter((d) => {
        if (!isHighSignalForPostEdit(d) || isKnownRobloxGlobalFp(d, relFile)) return false;
        if (!target) return true;
        const df = normalizePathForMatch(d.file || "");
        return Boolean(df && (df === target || df.endsWith(`/${target}`)));
    });
    if (highSignal.length === 0) return [];
    if (Array.isArray(beforeFingerprints)) {
        const priorCounts = new Map();
        for (const fp of beforeFingerprints) priorCounts.set(fp, (priorCounts.get(fp) || 0) + 1);
        const delta = [];
        for (const d of highSignal) {
            const fp = diagnosticFingerprint(d);
            const rem = priorCounts.get(fp) || 0;
            if (rem > 0) priorCounts.set(fp, rem - 1);
            else delta.push(d);
        }
        return delta;
    }
    if (Array.isArray(touchedLines) && touchedLines.length > 0) {
        const radius = 5;
        return highSignal.filter((d) => {
            const ln = Number(d.line) || 0;
            if (ln <= 0) return false;
            return touchedLines.some((t) => {
                if (Array.isArray(t) && t.length >= 2) {
                    const start = Number(t[0]) || 0;
                    const end = Number(t[1]) || start;
                    const lo = Math.min(start, end);
                    const hi = Math.max(start, end);
                    return ln >= lo - radius && ln <= hi + radius;
                }
                return Math.abs(ln - Number(t)) <= radius;
            });
        });
    }
    return highSignal;
}

function normalizePathForMatch(p) {
    if (!p) return "";
    return String(p).replace(/\\/g, "/").replace(/^\.\//, "");
}

function truncateUtf8(text, maxBytes, suffix = "…") {
    const raw = String(text ?? "");
    if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    const budget = Math.max(0, maxBytes - suffixBytes);
    let out = "";
    let used = 0;
    for (const ch of raw) {
        const cb = Buffer.byteLength(ch, "utf8");
        if (used + cb > budget) break;
        out += ch;
        used += cb;
    }
    return `${out}${suffix}`;
}

function sortDiagnostics(list) {
    return [...list].sort((a, b) => {
        const sa = SEVERITY_RANK[a?.severity] ?? 9;
        const sb = SEVERITY_RANK[b?.severity] ?? 9;
        if (sa !== sb) return sa - sb;
        const fa = String(a?.file || "");
        const fb = String(b?.file || "");
        if (fa !== fb) return fa < fb ? -1 : 1;
        const la = Number(a?.line) || 0;
        const lb = Number(b?.line) || 0;
        if (la !== lb) return la - lb;
        return (Number(a?.col) || 0) - (Number(b?.col) || 0);
    });
}

function isHighSignalForPostEdit(diag) {
    if (!diag || typeof diag !== "object") return false;
    const sev = String(diag.severity || "").toLowerCase();
    if (sev === "error") return true;
    if (sev !== "warning") return false;
    if (diag.code && LOW_SIGNAL_WARNING_CODE_RE.test(String(diag.code))) return false;
    if (diag.message && LOW_SIGNAL_WARNING_MSG_RE.test(String(diag.message))) return false;
    return true;
}

/**
 * Format diagnostics report for `plexer diag`.
 * Accepts either a `runDiagnostics()` result object or an array of diagnostic items.
 */
export function formatDiagnostics(result, { maxItems = 25, maxBytes = 4000 } = {}) {
    const isArray = Array.isArray(result);
    const diagnostics = isArray ? result : Array.isArray(result?.diagnostics) ? result.diagnostics : [];
    const meta = isArray ? {} : result || {};
    const metaParts = [];
    if (meta.langId) metaParts.push(meta.langId);
    if (Number.isFinite(meta.elapsedMs)) metaParts.push(`${(meta.elapsedMs / 1000).toFixed(1)} s`);
    const metaStr = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";

    if (!isArray && meta.source === "none" && diagnostics.length === 0) {
        return truncateUtf8(
            "[plexer diag] unavailable (no LSP/CLI checker detected; install a language server or set PLEXER_LSP_ALLOW_LOCAL_BIN=1)",
            maxBytes,
        );
    }
    if (
        !isArray &&
        diagnostics.length === 0 &&
        (meta.ok === false || meta.stale === true || meta.timedOut === true || meta.truncated === true)
    ) {
        const status = meta.stale ? "stale" : meta.timedOut ? "timed out" : meta.truncated ? "truncated" : "failed";
        return truncateUtf8(`[plexer diag] unavailable (${status})${metaStr}`, maxBytes);
    }
    if (diagnostics.length === 0) {
        const partialNote = !isArray && meta.partial ? " [partial: open files only]" : "";
        return truncateUtf8(`[plexer diag] no problems${partialNote}${metaStr}`, maxBytes);
    }

    const sorted = sortDiagnostics(diagnostics);
    let errors = 0;
    let warnings = 0;
    let infos = 0;
    for (const d of sorted) {
        if (d.severity === "error") errors++;
        else if (d.severity === "warning") warnings++;
        else infos++;
    }

    const counts = [];
    if (errors > 0) counts.push(`${errors} ${errors === 1 ? "error" : "errors"}`);
    if (warnings > 0) counts.push(`${warnings} ${warnings === 1 ? "warning" : "warnings"}`);
    if (infos > 0) counts.push(`${infos} info`);

    const header = `[plexer diag] ${counts.join(", ")}${metaStr}`;
    const limit = Math.max(1, Number.isFinite(maxItems) ? maxItems : 25);
    const lines = [header];
    let usedBytes = Buffer.byteLength(header, "utf8");
    let shown = 0;

    const reserveFooter = 28;
    for (const d of sorted) {
        if (shown >= limit) break;
        const loc = `${d.file || "<unknown>"}:${d.line || 1}:${d.col || 1}`;
        const tag = d.code ? `[${d.severity} ${d.code}]` : `[${d.severity}]`;
        const msg = String(d.message || "")
            .replace(/\s+/g, " ")
            .trim();
        const line = `  ${loc} ${tag} ${msg}`;
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;

        if (usedBytes + lineBytes + reserveFooter > maxBytes && shown > 0) {
            break;
        }
        if (usedBytes + lineBytes > maxBytes) {
            const avail = Math.max(24, maxBytes - usedBytes - 1);
            lines.push(truncateUtf8(line, avail));
            usedBytes = maxBytes;
            shown++;
            break;
        }

        lines.push(line);
        usedBytes += lineBytes;
        shown++;
    }

    const remaining = sorted.length - shown;
    if (remaining > 0) {
        const footer = `  ... +${remaining} more`;
        if (usedBytes + Buffer.byteLength(footer, "utf8") + 1 <= maxBytes) {
            lines.push(footer);
        }
    }

    const output = lines.join("\n");
    return Buffer.byteLength(output, "utf8") <= maxBytes ? output : truncateUtf8(output, maxBytes);
}

/**
 * Ultra-compact 1-2 line `[plexer lsp] ...` injection for `PostToolUse`.
 * Only emits errors or high-signal warnings on the edited file; returns `""` when clean.
 */
export function formatPostEditLspAdvisory(diagnostics, relFile, { maxItems = 3, maxBytes = 320 } = {}) {
    const rawList = Array.isArray(diagnostics)
        ? diagnostics
        : Array.isArray(diagnostics?.diagnostics)
          ? diagnostics.diagnostics
          : [];
    if (rawList.length === 0 || !relFile || isNegativeTestFixturePath(relFile)) return "";

    const target = normalizePathForMatch(relFile);
    const filtered = rawList.filter((d) => {
        if (!isHighSignalForPostEdit(d) || isKnownRobloxGlobalFp(d, relFile)) return false;
        const df = normalizePathForMatch(d.file || "");
        if (!df) return false;
        return df === target || df.endsWith(`/${target}`);
    });

    if (filtered.length === 0) return "";

    const sorted = sortDiagnostics(filtered);
    const limit = Math.max(1, Number.isFinite(maxItems) ? maxItems : 3);
    const picked = sorted.slice(0, limit);
    const extra = sorted.length - picked.length;

    const formatPart = (d) => {
        const tag = d.code ? `[${d.code}] ` : d.severity === "warning" ? "[warn] " : "";
        const msg = String(d.message || "")
            .replace(/\s+/g, " ")
            .trim();
        return `L${d.line || 1} ${tag}${msg}`;
    };

    if (picked.length === 1 && extra === 0) {
        const single = `[plexer lsp] ${target}:${picked[0].line || 1} ${formatPart(picked[0]).replace(/^L\d+\s+/, "")}`;
        return truncateUtf8(single, maxBytes);
    }

    const errors = sorted.filter((d) => d.severity === "error").length;
    const warnings = sorted.length - errors;
    const summaryBits = [];
    if (errors > 0) summaryBits.push(`${errors}E`);
    if (warnings > 0) summaryBits.push(`${warnings}W`);

    const prefix = `[plexer lsp] ${target} (${summaryBits.join("/")}): `;
    const suffix = extra > 0 ? ` (+${extra} more)` : "";
    const joined = `${prefix}${picked.map(formatPart).join("; ")}${suffix}`;

    if (Buffer.byteLength(joined, "utf8") <= maxBytes) {
        return joined;
    }

    // Fit tightly within maxBytes (at most 2 lines)
    const line1 = `[plexer lsp] ${target} (${summaryBits.join("/")}): ${formatPart(picked[0])}`;
    if (picked.length === 1 || Buffer.byteLength(line1, "utf8") >= maxBytes - 24) {
        return truncateUtf8(line1 + suffix, maxBytes);
    }

    const restParts = picked.slice(1).map(formatPart).join("; ") + suffix;
    const line2Budget = maxBytes - Buffer.byteLength(line1, "utf8") - 1;
    if (line2Budget < 16) {
        return truncateUtf8(line1 + suffix, maxBytes);
    }
    const line2 = truncateUtf8(`  ${restParts}`, line2Budget);
    const twoLine = `${line1}\n${line2}`;
    return Buffer.byteLength(twoLine, "utf8") <= maxBytes ? twoLine : truncateUtf8(twoLine, maxBytes);
}
