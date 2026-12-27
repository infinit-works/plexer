/**
 * MCP `plexer_health` dispatch and formatting (`src/mcp/health-tool.js`).
 */
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { truncateFenceSafeBytes } from "../util/truncate.js";

export const MCP_HEALTH_MAX_BYTES = 16000;
export const HEALTH_MCP_FORMATS = ["text", "json", "sarif"];

let healthModsPromise;
const getHealthMods = () =>
    (healthModsPromise ??= Promise.all([import("../health/index.js"), import("../health/format.js")]));
const optStr = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const optNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export const capMcpBytes = (text, maxBytes = MCP_HEALTH_MAX_BYTES) =>
    truncateFenceSafeBytes(text, maxBytes, {
        footer: `… (truncated to MCP ${Number((maxBytes / 1000).toFixed(1))} KB cap)\n`,
    });

const mergeHealthArgs = (raw) => ({
    ...(raw?.options && typeof raw.options === "object" ? raw.options : {}),
    ...(raw ?? {}),
});
const healthActionOf = ({ action }) => (typeof action === "string" ? action.toLowerCase().trim() : "scan");
const appliesFix = (args) => args.apply === true && args.dryRun !== true && args.dry_run !== true;

export function validateReadOnlyBatchHealthOp(item) {
    const merged = mergeHealthArgs(item);
    const action = healthActionOf(merged);
    if (action === "fix" && appliesFix(merged)) {
        return {
            ok: false,
            error: 'plexer_batch is read-only and rejects mutating health action "fix" with apply: true (use plexer_health or `plexer health fix --apply`)',
        };
    }
    if (action === "review" && (merged.importFile !== undefined || merged.import !== undefined)) {
        return {
            ok: false,
            error: 'plexer_batch is read-only and rejects mutating health action "review" with importFile/import (use plexer_health or `plexer health review --import`)',
        };
    }
    if (merged.save === true) {
        return {
            ok: false,
            error: "plexer_batch is read-only and rejects mutating health option save: true (use plexer_health or `plexer health scan --save`)",
        };
    }
    const safeArgs = { ...(item ?? {}), stateless: true, save: false };
    if (safeArgs.options && typeof safeArgs.options === "object")
        safeArgs.options = { ...safeArgs.options, stateless: true, save: false };
    return { ok: true, safeArgs };
}

function binarySearchCap(total, renderAt, maxBytes) {
    let lo = 0,
        hi = total,
        best = renderAt(0);
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = renderAt(mid);
        if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
            best = candidate;
            lo = mid + 1;
        } else hi = mid - 1;
    }
    return best;
}

function capHealthJson(res, rawText, maxBytes = MCP_HEALTH_MAX_BYTES) {
    if (Buffer.byteLength(rawText, "utf8") <= maxBytes) return rawText;
    if (res && typeof res === "object" && Array.isArray(res.findings)) {
        const total = res.findings.length;
        const best = binarySearchCap(
            total,
            (k) =>
                JSON.stringify({
                    ...res,
                    findings: res.findings.slice(0, k),
                    truncated: true,
                    totalFindings: total,
                    omittedFindings: total - k,
                }),
            Math.max(0, maxBytes - 1),
        );
        if (Buffer.byteLength(best, "utf8") + 1 <= maxBytes) return `${best}\n`;
    }
    const summary = {
        truncated: true,
        mode: res?.mode ?? "health",
        score: res?.score ?? null,
        totalFindings: Array.isArray(res?.findings) ? res.findings.length : undefined,
        summary: "Output exceeded MCP 16 KB cap; pass --in or --only to narrow scope.",
    };
    const compact = `${JSON.stringify(summary)}\n`;
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) return compact;
    return `${JSON.stringify({ truncated: true, mode: String(res?.mode ?? "health").slice(0, 32) })}\n`;
}

export function capHealthSarif(rawText, maxBytes = MCP_HEALTH_MAX_BYTES) {
    if (Buffer.byteLength(rawText, "utf8") <= maxBytes) return rawText;
    try {
        const sarif = JSON.parse(rawText),
            runs = Array.isArray(sarif?.runs) ? sarif.runs : [];
        if (runs.length > 0) {
            const total = runs.reduce((acc, r) => acc + (Array.isArray(r?.results) ? r.results.length : 0), 0);
            const best = binarySearchCap(
                total,
                (limitTotal) => {
                    let rem = limitTotal;
                    return JSON.stringify({
                        ...sarif,
                        runs: runs.map((r) => {
                            const list = Array.isArray(r?.results) ? r.results : [];
                            const take = Math.min(list.length, rem);
                            rem -= take;
                            const omitted = list.length - take;
                            return {
                                ...r,
                                results: list.slice(0, take),
                                properties:
                                    omitted > 0
                                        ? {
                                              ...(r?.properties ?? {}),
                                              truncated: true,
                                              totalResults: list.length,
                                              omittedResults: omitted,
                                          }
                                        : r?.properties,
                            };
                        }),
                    });
                },
                maxBytes,
            );
            if (Buffer.byteLength(best, "utf8") <= maxBytes) return `${best}\n`;
        }
    } catch {
        /* fallback to minimal SARIF */
    }
    return `${JSON.stringify({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0", runs: [] })}\n`;
}

const capHealthOutput = (res, fmt, text) =>
    fmt === "json" ? capHealthJson(res, text) : fmt === "sarif" ? capHealthSarif(text) : capMcpBytes(text);
const parseInPaths = (args) =>
    Array.isArray(args.in)
        ? args.in.map(String).filter(Boolean)
        : optStr(args.in)
          ? [optStr(args.in)]
          : optStr(args.path)
            ? [optStr(args.path)]
            : undefined;

const diffBase = (args) => (args.diff === true ? (optStr(args.base) ?? true) : optStr(args.diff));
const limitOr = (args, fallback) => optNum(args.top) ?? optNum(args.limit) ?? fallback;
const findingFilters = (args) => ({
    in: parseInPaths(args),
    only: optStr(args.only),
    failOn: optStr(args.failOn ?? args.fail_on),
    newOnly: args.newOnly === true || args.new_only === true,
    ratchet: args.ratchet === true,
});
const parseLenses = ({ lenses, lens }) => {
    if (Array.isArray(lenses)) return lenses.map(String).filter(Boolean);
    return optStr(lens)
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
};
const findingsText = (fmtApi, res, args) =>
    args.format === "sarif"
        ? fmtApi.formatHealthSarif(res)
        : fmtApi.formatHealthText(res, { top: limitOr(args, 25), summary: args.summary === true });
const thresholdFailed = (res) => Boolean(res.failCheck?.failed);
const notOk = (res) => res.ok === false;

/**
 * Per action: `run` calls the health API with `options`, `text` formats its answer when it is not JSON,
 * and `isError` tells whether the answer counts as a failure.
 */
const HEALTH_ACTIONS = {
    scan: {
        run: "runHealthScan",
        options: (args) => ({
            ...findingFilters(args),
            diff: diffBase(args),
            base: optStr(args.base),
            save: args.save === true,
            stateless: args.stateless === true,
        }),
        text: findingsText,
        isError: thresholdFailed,
        mutates: (_res, args) => !args.stateless,
    },
    check: {
        run: "runHealthCheck",
        options: (args) => ({ ...findingFilters(args), base: optStr(args.base) ?? optStr(args.target) }),
        text: findingsText,
        isError: thresholdFailed,
    },
    tree: {
        run: "runHealthTree",
        options: (args) => ({
            dir: optStr(args.subdir) ?? optStr(args.target) ?? parseInPaths(args)?.[0] ?? "",
            stateless: args.stateless === true,
        }),
        text: (fmtApi, res, args) =>
            fmtApi.formatHealthTree(res, {
                depth: optNum(args.depth) ?? 2,
                sort: optStr(args.sort) ?? "issues",
                detail: args.detail === true,
            }),
    },
    fix: {
        run: "runHealthFix",
        options: (args) => ({
            rule: optStr(args.rule) ?? optStr(args.target),
            in: parseInPaths(args),
            apply: appliesFix(args),
        }),
        text: (fmtApi, res) => fmtApi.formatHealthFix(res),
        isError: notOk,
        mutates: (res, args) => appliesFix(args) && res.filesChanged > 0,
    },
    review: {
        run: "runHealthReview",
        options: (args) => ({
            diff: diffBase(args),
            base: optStr(args.base),
            prepare: args.prepare === true,
            importFile: args.importFile ?? args.import ?? undefined,
            lenses: parseLenses(args),
            top: optNum(args.top) ?? 20,
        }),
        text: (fmtApi, res) => fmtApi.formatHealthReview(res),
        isError: notOk,
    },
    trend: {
        run: "runHealthTrend",
        options: (args) => ({ scope: optStr(args.scope) ?? "repo", limit: limitOr(args, 10) }),
        text: (fmtApi, res) => fmtApi.formatHealthTrend(res),
    },
    next: {
        run: "runHealthNext",
        options: (args) => ({ in: parseInPaths(args), only: optStr(args.only), limit: limitOr(args, 5) }),
        text: (fmtApi, res) => fmtApi.formatHealthNext(res),
    },
};
export const HEALTH_MCP_ACTIONS = Object.keys(HEALTH_ACTIONS);

export async function runSingleHealthTool(root, rawArgs, dirOverride, { noGraphMessage, onMutate } = {}) {
    const args = mergeHealthArgs(rawArgs);
    const action = healthActionOf(args);
    if (!Object.hasOwn(HEALTH_ACTIONS, action))
        return { text: `invalid health action "${action}" — allowed: ${HEALTH_MCP_ACTIONS.join(", ")}`, isError: true };
    if (!loadGraphCached(contextDirFor(root, dirOverride)))
        return { text: noGraphMessage || "no graph found — run `plexer build` first", isError: true };

    const [healthApi, fmtApi] = await getHealthMods();
    const { run, options, text, isError, mutates } = HEALTH_ACTIONS[action];
    try {
        const res = await healthApi[run](root, { contextDir: dirOverride, ...options(args) });
        if (mutates?.(res, args)) onMutate?.(root);
        const failed = isError?.(res) ?? false;
        const raw = args.format === "json" ? fmtApi.formatHealthJson(res) : text(fmtApi, res, args);
        return {
            text: capHealthOutput(res, args.format, raw),
            isError: failed,
            ...(isError === thresholdFailed ? { thresholdFailed: failed } : {}),
        };
    } catch (err) {
        return { text: `plexer health ${action}: ${err?.message || String(err)}`, isError: true };
    }
}
