/**
 * MCP `plexer_health` dispatch and formatting (`src/mcp/health-tool.js`).
 */
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { truncateFenceSafeBytes } from "../util/truncate.js";

export const MCP_HEALTH_MAX_BYTES = 16000;
export const HEALTH_MCP_ACTIONS = ["scan", "check", "tree", "fix", "review", "trend", "next"];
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

export function validateReadOnlyBatchHealthOp(item) {
    const merged = { ...(item?.options && typeof item.options === "object" ? item.options : {}), ...(item ?? {}) };
    const action = typeof merged.action === "string" ? merged.action.toLowerCase().trim() : "scan";
    if (action === "fix" && merged.apply === true && merged.dryRun !== true && merged.dry_run !== true) {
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
    const compact = `${JSON.stringify({ truncated: true, mode: res?.mode ?? "health", score: res?.score ?? null, totalFindings: Array.isArray(res?.findings) ? res.findings.length : undefined, summary: "Output exceeded MCP 16 KB cap; pass --in or --only to narrow scope." })}\n`;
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

export async function runSingleHealthTool(root, rawArgs, dirOverride, { noGraphMessage, onMutate } = {}) {
    const args = {
        ...(rawArgs?.options && typeof rawArgs.options === "object" ? rawArgs.options : {}),
        ...(rawArgs ?? {}),
    };
    const action = typeof args.action === "string" ? args.action.toLowerCase().trim() : "scan";
    if (!HEALTH_MCP_ACTIONS.includes(action))
        return { text: `invalid health action "${action}" — allowed: ${HEALTH_MCP_ACTIONS.join(", ")}`, isError: true };
    if (!loadGraphCached(contextDirFor(root, dirOverride)))
        return { text: noGraphMessage || "no graph found — run `plexer build` first", isError: true };

    const [healthApi, fmtApi] = await getHealthMods();
    const fmt = args.format === "json" ? "json" : args.format === "sarif" ? "sarif" : "text";
    const inPaths = parseInPaths(args);
    const fmtScanCheck = (res) =>
        fmt === "json"
            ? fmtApi.formatHealthJson(res)
            : fmt === "sarif"
              ? fmtApi.formatHealthSarif(res)
              : fmtApi.formatHealthText(res, {
                    top: optNum(args.top) ?? optNum(args.limit) ?? 25,
                    summary: args.summary === true,
                });

    try {
        if (action === "scan" || action === "check") {
            const res =
                action === "scan"
                    ? await healthApi.runHealthScan(root, {
                          contextDir: dirOverride,
                          diff: args.diff === true ? (optStr(args.base) ?? true) : optStr(args.diff),
                          base: optStr(args.base),
                          in: inPaths,
                          only: optStr(args.only),
                          failOn: optStr(args.failOn ?? args.fail_on),
                          newOnly: args.newOnly === true || args.new_only === true,
                          ratchet: args.ratchet === true,
                          save: args.save === true,
                          stateless: args.stateless === true,
                      })
                    : await healthApi.runHealthCheck(root, {
                          contextDir: dirOverride,
                          base: optStr(args.base) ?? optStr(args.target),
                          in: inPaths,
                          only: optStr(args.only),
                          failOn: optStr(args.failOn ?? args.fail_on),
                          newOnly: args.newOnly === true || args.new_only === true,
                          ratchet: args.ratchet === true,
                      });
            if (action === "scan" && !args.stateless) onMutate?.(root);
            const failed = Boolean(res.failCheck?.failed);
            return { text: capHealthOutput(res, fmt, fmtScanCheck(res)), isError: failed, thresholdFailed: failed };
        }
        if (action === "tree") {
            const res = await healthApi.runHealthTree(root, {
                contextDir: dirOverride,
                dir: optStr(args.subdir) ?? optStr(args.target) ?? inPaths?.[0] ?? "",
                stateless: args.stateless === true,
            });
            return {
                text: capHealthOutput(
                    res,
                    fmt,
                    fmt === "json"
                        ? fmtApi.formatHealthJson(res)
                        : fmtApi.formatHealthTree(res, {
                              depth: optNum(args.depth) ?? 2,
                              sort: optStr(args.sort) ?? "issues",
                              detail: args.detail === true,
                          }),
                ),
                isError: false,
            };
        }
        if (action === "trend") {
            const res = healthApi.runHealthTrend(root, {
                contextDir: dirOverride,
                scope: optStr(args.scope) ?? "repo",
                limit: optNum(args.top) ?? optNum(args.limit) ?? 10,
            });
            return {
                text: capHealthOutput(
                    res,
                    fmt,
                    fmt === "json" ? fmtApi.formatHealthJson(res) : fmtApi.formatHealthTrend(res),
                ),
                isError: false,
            };
        }
        if (action === "next") {
            const res = await healthApi.runHealthNext(root, {
                contextDir: dirOverride,
                in: inPaths,
                only: optStr(args.only),
                limit: optNum(args.top) ?? optNum(args.limit) ?? 5,
            });
            return {
                text: capHealthOutput(
                    res,
                    fmt,
                    fmt === "json" ? fmtApi.formatHealthJson(res) : fmtApi.formatHealthNext(res),
                ),
                isError: false,
            };
        }
        if (action === "fix") {
            const apply = args.apply === true && args.dryRun !== true && args.dry_run !== true;
            const res = await healthApi.runHealthFix(root, {
                contextDir: dirOverride,
                rule: optStr(args.rule) ?? optStr(args.target),
                in: inPaths,
                apply,
            });
            if (apply && res.filesChanged > 0) onMutate?.(root);
            return {
                text: capHealthOutput(
                    res,
                    fmt,
                    fmt === "json" ? fmtApi.formatHealthJson(res) : fmtApi.formatHealthFix(res),
                ),
                isError: res.ok === false,
            };
        }
        const lenses = Array.isArray(args.lenses)
            ? args.lenses.map(String).filter(Boolean)
            : optStr(args.lens)
              ? optStr(args.lens)
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean)
              : undefined;
        const res = await healthApi.runHealthReview(root, {
            contextDir: dirOverride,
            diff: args.diff === true ? (optStr(args.base) ?? true) : optStr(args.diff),
            base: optStr(args.base),
            prepare: args.prepare === true,
            importFile: args.importFile ?? args.import ?? undefined,
            lenses,
            top: optNum(args.top) ?? 20,
        });
        return {
            text: capHealthOutput(
                res,
                fmt,
                fmt === "json" ? fmtApi.formatHealthJson(res) : fmtApi.formatHealthReview(res),
            ),
            isError: res.ok === false,
        };
    } catch (err) {
        return { text: `plexer health ${action}: ${err?.message || String(err)}`, isError: true };
    }
}
