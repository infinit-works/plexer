/**
 * Markdown formatting for `plexer ask` context packs.
 */
import { scopeLabel } from "../context/scopes.js";
import { GENERIC_MEMBER_NAMES } from "../util/id.js";
import { plural } from "../util/span.js";
import { isRedundantSnippet } from "./text-helpers.js";

function formatStructuralAskHits(hits, lines) {
    for (const h of hits) {
        const tail = h.snippet && !isRedundantSnippet(h.snippet, h.code, h.pointer) ? ` — ${h.snippet}` : "";
        lines.push(`- ${h.title}  ${h.pointer}  (${h.relation})${tail}`);
        if (h.code)
            lines.push("", "```", h.code, "```", "");
    }
}

function filterDisplayRelated(h) {
    if (!h.related?.length)
        return [];
    const helperSet = h.helperPointers?.length ? new Set(h.helperPointers) : null;
    const callSites = h.callSites?.length ? h.callSites : null;
    if (!helperSet && !callSites)
        return h.related;
    return h.related.filter((relItem) => {
        const lParen = relItem.lastIndexOf("(");
        const rParen = relItem.lastIndexOf(")");
        if (lParen < 0 || rParen <= lParen)
            return true;
        const ptr = relItem.slice(lParen + 1, rParen);
        if (helperSet?.has(ptr))
            return false;
        if (relItem.startsWith("← ") && callSites?.some((cs) => cs.includes(ptr)))
            return false;
        return true;
    });
}

function formatLexicalAskHit(h, i, r, lines) {
    const label = r.scopes && h.scope ? `[${h.scope}/] ` : "";
    lines.push(`${i + 1}. ${label}${h.title} — ${h.pointer}`);
    if (h.snippet && !isRedundantSnippet(h.snippet, h.code, h.pointer)) {
        const maxSnip = h.code ? 140 : 96;
        const snip = h.snippet.length > maxSnip ? `${h.snippet.slice(0, maxSnip - 1)}…` : h.snippet;
        lines.push(`   ${snip}`);
    }
    if (h.related?.length && (h.code || i < 2)) {
        const rel = filterDisplayRelated(h);
        if (rel.length > 0)
            lines.push(`   related: ${rel.join(", ")}`);
    }
    if (h.callSites?.length) {
        lines.push(`   call sites (${h.callSites.length}):`);
        for (const cs of h.callSites)
            lines.push(`     ← ${cs}`);
    }
    if (h.code)
        lines.push("", "```", h.code, "```");
    lines.push("");
}

function isStrongTopLexicalHit(r) {
    if (!r.hits.length)
        return false;
    if ((r.coverageStrong ?? 0) >= 0.3 || (r.coverage ?? 0) >= 0.65)
        return true;
    const rawSym = (r.hits[0].title ?? "").split(" · ")[0] ?? "";
    const symBare = (rawSym.split(/[.:#]/).pop() ?? rawSym).toLowerCase();
    const qNorm = String(r.query ?? "").trim().replace(/^`+|`+$/g, "").toLowerCase();
    if (!symBare || !qNorm)
        return false;
    if (qNorm === rawSym.toLowerCase() || qNorm === symBare)
        return true;
    if (!GENERIC_MEMBER_NAMES.has(symBare) && symBare.length >= 3) {
        const escaped = symBare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`\\b${escaped}\\b`).test(qNorm);
    }
    return false;
}

function escalationNudge(r, mcpMode = false) {
    if ((r.mode !== "lexical" && r.mode !== "empty") || r.hits.length > 3)
        return "";
    if (r.hits.length >= 1 && isStrongTopLexicalHit(r))
        return "";
    const n = r.hits.length;
    if (mcpMode) {
        return `\n\n[plexer] ${n === 0 ? "no hits" : plural(n, "hit")} — try \`plexer_find_all\`, \`plexer_file_api\`, or \`plexer_trace_calls\`.`;
    }
    return `\n\n[plexer] ${n === 0 ? "no hits" : plural(n, "hit")} — try \`plexer grep "<lit>"\`, \`skeleton <file>\`, or \`callers <sym>\`.`;
}

function scopeFooterLines(r) {
    if (!r.scopes)
        return [];
    const perScope = new Map();
    for (const h of r.hits)
        if (h.scope !== undefined)
            perScope.set(h.scope, (perScope.get(h.scope) ?? 0) + 1);
    const parts = [...perScope]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([s, c]) => `${scopeLabel(s)} (${c})`);
    const out = parts.length ? [`matched in: ${parts.join(" · ")}`] : [];
    for (const m of r.scopes.alsoMatched)
        out.push(`also matched: ${scopeLabel(m.scope)} — narrow with --in ${scopeLabel(m.scope)}`);
    return out;
}

/** Render an {@link AskResult} as a compact markdown context pack. */
export function formatAsk(r, opts = {}) {
    const qHead = r.query.length > 64 ? `${r.query.slice(0, 61)}…` : r.query;
    const head = `plexer ask — "${qHead}"  (${r.mode})`;
    const noteBlock = r.note
        ? r.note
            .split("\n")
            .map((l) => (l.startsWith("structural index:") ? `⚠ ${l}` : l))
            .join("\n")
        : "";
    const mcpMode = Boolean(opts?.mcpMode);
    if (r.hits.length === 0)
        return `${head}\n\n${noteBlock || "no matches."}${escalationNudge(r, mcpMode)}\n`;
    const lines = noteBlock ? [head, "", noteBlock, ""] : [head, ""];
    if (r.mode === "structural") {
        formatStructuralAskHits(r.hits, lines);
    }
    else {
        r.hits.forEach((h, i) => formatLexicalAskHit(h, i, r, lines));
        lines.push(...scopeFooterLines(r));
    }
    const body = lines.join("\n").trimEnd();
    return body + escalationNudge(r, mcpMode) + "\n";
}
