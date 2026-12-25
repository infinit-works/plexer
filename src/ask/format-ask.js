/** Markdown formatting for `plexer ask` context packs. */
import { scopeLabel } from "../context/scopes.js";
import { GENERIC_MEMBER_NAMES } from "../util/id.js";
import { plural } from "../util/spans.js";
import { NO_GOOD_MATCH } from "./relevance.js";
import { isRedundantSnippet, isRepeatedCaller, markdownFence } from "./text-helpers.js";

function filterDisplayRelated(h) {
    if (!h.related?.length) return [];
    const helperSet = h.helperPointers?.length ? new Set(h.helperPointers) : null;
    const callSites = h.callSites?.length ? h.callSites : null;
    if (!helperSet && !callSites) return h.related;
    return h.related.filter((item) => {
        const l = item.lastIndexOf("(");
        const r = item.lastIndexOf(")");
        if (l < 0 || r <= l) return true;
        const ptr = item.slice(l + 1, r);
        return !helperSet?.has(ptr) && !isRepeatedCaller(item, callSites);
    });
}

function escalationNudge(r, mcpMode = false) {
    if ((r.mode !== "lexical" && r.mode !== "empty") || r.hits.length > 3) return "";
    if (r.hits.length >= 1) {
        if ((r.coverageStrong ?? 0) >= 0.3 || (r.coverage ?? 0) >= 0.65) return "";
        const rawSym = (r.hits[0].title ?? "").split(" · ")[0] ?? "";
        const symBare = (rawSym.split(/[.:#]/).pop() ?? rawSym).toLowerCase();
        const qNorm = String(r.query ?? "").trim().replace(/^`+|`+$/g, "").toLowerCase();
        if (
            symBare && qNorm && (
                qNorm === rawSym.toLowerCase() || qNorm === symBare ||
                (!GENERIC_MEMBER_NAMES.has(symBare) && symBare.length >= 3 &&
                    new RegExp(`\\b${symBare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(qNorm))
            )
        ) return "";
    }
    const label = r.hits.length === 0 ? "no hits" : plural(r.hits.length, "hit");
    return mcpMode
        ? `\n\n[plexer] ${label} — try \`plexer_find_all\`, \`plexer_file_api\`, or \`plexer_trace_calls\`.`
        : `\n\n[plexer] ${label} — try \`plexer grep "<lit>"\`, \`skeleton <file>\`, or \`callers <sym>\`.`;
}

export function formatAsk(r, opts = {}) {
    const head = `plexer ask — "${r.query.length > 64 ? `${r.query.slice(0, 61)}…` : r.query}"  (${r.mode})`;
    const noteBlock = r.note
        ? r.note.split("\n").map((l) => (l.startsWith("structural index:") ? `⚠ ${l}` : l)).join("\n")
        : "";
    const nudge = escalationNudge(r, Boolean(opts?.mcpMode));
    if (!r.hits.length) return `${head}\n\n${noteBlock || "no matches."}${nudge}\n`;
    const lines = noteBlock ? [head, "", noteBlock, ""] : [head, ""];
    if (r.mode === "lexical" && r.confidenceTier === "exploratory") lines.push(NO_GOOD_MATCH, "");
    if (r.mode === "structural") {
        for (const h of r.hits) {
            const tail = h.snippet && !isRedundantSnippet(h.snippet, h.code, h.pointer) ? ` — ${h.snippet}` : "";
            lines.push(`- ${h.title}  ${h.pointer}  (${h.relation})${tail}`);
            if (h.code) { const f = markdownFence(h.code); lines.push("", f, h.code, f, ""); }
        }
    } else {
        r.hits.forEach((h, i) => {
            lines.push(`${i + 1}. ${r.scopes && h.scope ? `[${h.scope}/] ` : ""}${h.title} — ${h.pointer}`);
            if (h.snippet && !isRedundantSnippet(h.snippet, h.code, h.pointer)) {
                const max = h.code ? 140 : 96;
                lines.push(`   ${h.snippet.length > max ? `${h.snippet.slice(0, max - 1)}…` : h.snippet}`);
            }
            if (h.related?.length && (h.code || i < 2)) {
                const rel = filterDisplayRelated(h);
                if (rel.length) lines.push(`   related: ${rel.join(", ")}`);
            }
            if (h.callSites?.length) {
                lines.push(`   call sites (${h.callSites.length}):`, ...h.callSites.map((cs) => `     ← ${cs}`));
            }
            if (h.code) { const f = markdownFence(h.code); lines.push("", f, h.code, f); }
            lines.push("");
        });
        if (r.scopes) {
            const perScope = new Map();
            for (const h of r.hits) if (h.scope !== undefined) perScope.set(h.scope, (perScope.get(h.scope) ?? 0) + 1);
            const parts = [...perScope]
                .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
                .map(([s, c]) => `${scopeLabel(s)} (${c})`);
            if (parts.length) lines.push(`matched in: ${parts.join(" · ")}`);
            for (const m of r.scopes.alsoMatched) {
                lines.push(`also matched: ${scopeLabel(m.scope)} — narrow with --in ${scopeLabel(m.scope)}`);
            }
        }
    }
    return lines.join("\n").trimEnd() + nudge + "\n";
}
