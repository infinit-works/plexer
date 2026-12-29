/** The text of the notes that hooks give. */
import { basename, relative, resolve } from "node:path";
import { isOutsideRelativePath } from "../util/spans.js";
import { COUPLED_RELATION_META } from "./engine/drift-links.js";
import { formatAstGuardAdvisory } from "./engine/ast-guard.js";

const TEST_OR_DATA_PATH_RE =
    /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?|archives?|testdata|__snapshots__|snapshots|reports|coverage|logs)\b|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|(?:^|\/)results[-_.][^/]*\.json$/i;

const C = {
    indigo: (s) => `\x1b[38;2;84;111;255m${s}\x1b[0m`,
    amber: (s) => `\x1b[38;2;224;165;68m${s}\x1b[0m`,
    muted: (s) => `\x1b[38;5;244m${s}\x1b[0m`,
    text: (s) => `\x1b[38;5;251m${s}\x1b[0m`,
};
const SEP = C.muted(" · ");

export function renderStatusline(stats, ctx = {}) {
    if (!stats) return [C.muted("◤ plexer · not built · run ") + C.text("plexer build")];
    const fresh = stats.syncing
        ? C.amber("syncing…")
        : stats.dirty
          ? C.amber(stats.staleCount > 0 ? `⚠ ${stats.staleCount} stale` : "⚠ stale")
          : C.indigo("✓ synced");
    const top = [
        C.muted("◤ ") + C.indigo("plexer"),
        C.text(`${stats.nodeCount} nodes / ${stats.edgeCount} edges`),
        fresh,
    ];
    const bottom = [];
    const { usedPct } = ctx;
    const tokLabel =
        typeof ctx.ctxTokens === "number" && ctx.ctxTokens > 0 ? `${Math.round(ctx.ctxTokens / 1000)}K` : "";
    if (typeof usedPct === "number") bottom.push(C.text(`ctx ${usedPct}%${tokLabel ? ` (${tokLabel})` : ""}`));
    else if (tokLabel) bottom.push(C.text(`ctx ${tokLabel}`));
    if (stats.lastFile) bottom.push(C.muted("last: ") + C.text(basename(stats.lastFile)));
    return bottom.length ? [top.join(SEP), C.muted("▸ ") + bottom.join(SEP)] : [top.join(SEP)];
}

function nodeIdsInFile(w, filePath, dir) {
    let norm = String(filePath ?? "").replace(/\\/g, "/");
    if (dir) {
        const normDir = String(dir).replace(/\\/g, "/").replace(/\/+$/, "");
        if (norm.startsWith(`${normDir}/`)) norm = norm.slice(normDir.length + 1);
    }
    const paths =
        w._nodesByPath ??
        (w.nodes ?? []).reduce((map, node) => {
            if (node.path) (map.get(node.path) ?? map.set(node.path, []).get(node.path)).push(node);
            return map;
        }, new Map());
    // Probe longest suffix first, including the exact path.
    for (let start = 0; start < norm.length; ) {
        const nodes = paths.get(norm.slice(start));
        if (nodes?.length) return new Set(nodes.map((n) => n.id));
        const slash = norm.indexOf("/", start);
        if (slash === -1) break;
        start = slash + 1;
    }
    return new Set();
}

export function incomingEdges(w, filePath, dir) {
    const ids = nodeIdsInFile(w, filePath, dir);
    if (!ids.size) return [];
    const byId = w._byId ?? new Map((w.nodes ?? []).map((n) => [n.id, n]));
    const isTestTarget = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?)\b|(?:\.|_)(?:test|spec)\.[a-z0-9]+$/i.test(
        filePath,
    );
    const candidates = w._inEdges ? [...ids].flatMap((id) => w._inEdges.get(id) ?? []) : (w.edges ?? []);
    return candidates.filter(
        (e) =>
            e.confidence !== "interface_dispatch" &&
            ids.has(e.target) &&
            !ids.has(e.source) &&
            (isTestTarget || !TEST_OR_DATA_PATH_RE.test(byId.get(e.source)?.path ?? "")),
    );
}

function getGraphBasenameCounts(w) {
    const nodes = w?.nodes ?? [];
    if (w?._basenameCounts && w._basenameCountsLen === nodes.length) return w._basenameCounts;
    const baseCounts = new Map();
    for (const n of nodes)
        if (n.kind === "file" && n.path) {
            const b = basename(n.path);
            baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
        }
    if (w && typeof w === "object") {
        Object.defineProperty(w, "_basenameCounts", {
            value: baseCounts,
            enumerable: false,
            configurable: true,
            writable: true,
        });
        Object.defineProperty(w, "_basenameCountsLen", {
            value: nodes.length,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return baseCounts;
}

export function formatBlastRadius(w, filePath, cap = 8, dir, opts = {}) {
    const edges = incomingEdges(w, filePath, dir);
    if (!edges.length) return null;
    const byId = w._byId ?? new Map((w.nodes ?? []).map((n) => [n.id, n]));
    const baseCounts = getGraphBasenameCounts(w);
    const displayFile = (p) => {
        const b = basename(p);
        if ((baseCounts.get(b) || 0) <= 1) return b;
        if (dir) {
            const rel = relative(resolve(dir), resolve(dir, p)).replace(/\\/g, "/");
            if (!isOutsideRelativePath(rel)) return rel;
        }
        return p.replace(/\\/g, "/");
    };
    const allItems = [
        ...new Set(
            edges.map((e) => {
                const n = byId.get(e.source);
                return ` • ${e.relation} ← ${n ? `${n.name} (${displayFile(n.path)})` : e.source}`;
            }),
        ),
    ];
    const items = allItems.slice(0, cap);
    const headerTarget =
        dir && (baseCounts.get(basename(filePath)) || 0) > 1
            ? relative(resolve(dir), resolve(filePath)).replace(/\\/g, "/") || basename(filePath)
            : basename(filePath);
    const header = `[plexer] blast radius for ${headerTarget}, who depends on it:`;
    const maxBytes = opts.maxBytes ?? Infinity;
    if (!Number.isFinite(maxBytes))
        return `${header}\n${items.join("\n")}${allItems.length > cap ? `\n • +${allItems.length - cap} more` : ""}`;
    const kept = [];
    for (const item of items) {
        if (Buffer.byteLength(`${header}\n${[...kept, item].join("\n")}`, "utf8") > maxBytes) break;
        kept.push(item);
    }
    if (!kept.length) return null;
    const rem = allItems.length - kept.length;
    const withRem = `${header}\n${kept.join("\n")}${rem > 0 ? `\n • +${rem} more` : ""}`;
    return Buffer.byteLength(withRem, "utf8") <= maxBytes ? withRem : `${header}\n${kept.join("\n")}`;
}

function formatCompactTestLine(relFile, tests, testCmd, maxLineBytes) {
    const topTest = tests[0];
    const candidates = [];
    if (testCmd) {
        if (testCmd.includes(topTest)) {
            candidates.push(` • test: plexer test ${relFile} (or: ${testCmd})`);
        } else {
            candidates.push(` • test: plexer test ${relFile} (or: ${testCmd}; ${topTest})`);
            candidates.push(` • test: plexer test ${relFile} (or: ${testCmd})`);
        }
    }
    candidates.push(` • test: plexer test ${relFile} (${tests.join(", ")})`);
    if (tests.length > 1) candidates.push(` • test: plexer test ${relFile} (${topTest})`);
    candidates.push(` • tests: ${tests.join(", ")}`);
    if (tests.length > 1) candidates.push(` • tests: ${topTest}`);
    for (const cand of candidates) {
        if (Buffer.byteLength(cand, "utf8") <= maxLineBytes) return cand;
    }
    return candidates[candidates.length - 1];
}

export function formatPostEditImpactAdvisory(relFile, impact = null, astFindings = [], opts = {}) {
    const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : 780;
    const lines = [];
    const symNames = (impact?.symbols ?? []).map((s) => (typeof s === "string" ? s : s?.name)).filter(Boolean);
    const callers = (impact?.callers ?? []).slice(0, 5);
    const tests = [...new Set((impact?.tests ?? []).filter(Boolean))].slice(0, 3);
    const driftLinks = Array.isArray(impact?.driftLinks) ? impact.driftLinks : [];
    const astLine = formatAstGuardAdvisory(relFile, astFindings);
    const testCmd = String(opts.testCmd ?? impact?.testCmd ?? "").trim();

    if (callers.length || tests.length || driftLinks.length) {
        lines.push(
            `[plexer] post-edit impact for ${relFile}${symNames.length ? `:${symNames.slice(0, 2).join(",")}` : ""}:`,
        );
        for (const c of callers) {
            const loc = c.line ? `${c.file}:L${c.line}` : c.file;
            const snip = c.snippet ? ` — ${String(c.snippet).replace(/\s+/g, " ").trim().slice(0, 72)}` : "";
            lines.push(` • ${c.relation || "calls"} ← ${c.symbol ? `${c.symbol} (${loc})` : loc}${snip}`);
        }
        if (tests.length) {
            const usedSoFar = lines.reduce((sum, ln) => sum + Buffer.byteLength(ln, "utf8") + 1, 0);
            const astReserved = astLine ? Buffer.byteLength(astLine, "utf8") + 1 : 0;
            const availForTest = Math.max(40, maxBytes - usedSoFar - astReserved);
            lines.push(formatCompactTestLine(relFile, tests, testCmd, availForTest));
        }
        if (driftLinks.length) {
            const seen = new Set();
            const entries = [];
            for (const d of driftLinks) {
                const target = d.target || d.path;
                if (!target || seen.has(target)) continue;
                seen.add(target);
                const relLabel =
                    COUPLED_RELATION_META[d.relation]?.label || d.label || d.kind || d.relation || "coupled";
                entries.push(`${target} (${relLabel})`);
                if (entries.length >= 3) break;
            }
            if (entries.length) lines.push(` • coupled: ${entries.join(", ")}`);
        }
    }
    if (astLine) lines.push(astLine);
    if (!lines.length) return null;
    const out = lines.join("\n");
    if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
    const bodyLines = astLine ? lines.slice(0, -1) : lines;
    const reserved = astLine ? Buffer.byteLength(astLine, "utf8") + 1 : 0;
    const kept = [];
    let used = 0;
    for (const ln of bodyLines) {
        const b = Buffer.byteLength(ln, "utf8") + 1;
        if (kept.length > 0 && used + b + reserved > maxBytes) break;
        kept.push(ln);
        used += b;
    }
    if (kept.length === 1 && bodyLines.length > 1) return astLine || null; // only the heading
    return [...kept, ...(astLine ? [astLine] : [])].join("\n") || null;
}

export const renderSubagent = (name) => C.muted("◤ ") + C.indigo(name);
