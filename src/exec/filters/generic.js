import { appendSpillHint, capHeadTailBytes, foldRepeatedLines, stripLeadingCmdWrappers, stripQuoted } from "./ansi.js";
import { smartDigest } from "../smart-digest.js";

const LIST_CMD_RE = /^(?:ls|find|fd|tree)\b/;
const LS_LONG_MODE_RE = /^[dlcbps-][rwxstST-]{9}/;

function isPlainListingCommand(cmd) {
    const raw = String(cmd || "");
    const core = stripLeadingCmdWrappers(raw);
    if (!LIST_CMD_RE.test(core)) return false;
    const unquoted = stripQuoted(raw);
    return !/[|;&\n]/.test(unquoted) && !/\s-exec(?:dir)?\b/.test(unquoted);
}

function filterDirectoryListing(normalized, maxBytes, spillHint) {
    const lines = normalized.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length <= 60 && Buffer.byteLength(normalized, "utf8") <= maxBytes) {
        return { text: normalized, truncated: false, filtered: false };
    }
    const byDir = new Map();
    const rootItems = [];
    for (const line of lines) {
        if (line.startsWith("total ")) continue;
        const slash = line.indexOf("/");
        if (slash > 0 && !LS_LONG_MODE_RE.test(line)) {
            const top = line.slice(0, slash + 1);
            if (!byDir.has(top)) byDir.set(top, []);
            byDir.get(top).push(line.slice(slash + 1));
        } else {
            rootItems.push(line);
        }
    }
    if (byDir.size >= 2) {
        const out = [`[plexer exec · listing · ${lines.length} entries grouped]`];
        if (rootItems.length)
            out.push(
                `  (root: ${rootItems.length}) ${rootItems.slice(0, 8).join(", ")}${rootItems.length > 8 ? `, … +${rootItems.length - 8}` : ""}`,
            );
        for (const [dir, items] of [...byDir.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 40)) {
            out.push(
                `  ${dir} (${items.length}): ${items.slice(0, 5).join(", ")}${items.length > 5 ? `, … +${items.length - 5}` : ""}`,
            );
        }
        return { text: capHeadTailBytes(out.join("\n"), maxBytes, spillHint).text, truncated: true, filtered: true };
    }
    const c = capHeadTailBytes(lines.join("\n"), maxBytes, spillHint);
    return { text: c.text, truncated: c.truncated, filtered: c.truncated };
}

export function filterGenericOutput(cmd, normalized, { maxBytes = 6000, spillHint = "" } = {}) {
    if (isPlainListingCommand(cmd)) return filterDirectoryListing(normalized, maxBytes, spillHint);
    const rawBytes = Buffer.byteLength(normalized, "utf8");
    if (rawBytes > maxBytes) {
        const hintReserve = spillHint ? Buffer.byteLength(spillHint, "utf8") + 1 : 0;
        const digestBudget = Math.max(400, maxBytes - hintReserve);
        const digest = smartDigest(normalized, { cmd, maxBytes: digestBudget, spillHint });
        if (digest.kind && digest.text) {
            const withHint = spillHint ? appendSpillHint(digest.text, spillHint, maxBytes) : digest.text;
            const outBytes = Buffer.byteLength(withHint, "utf8");
            if (outBytes < rawBytes && outBytes <= maxBytes) {
                return { text: withHint, truncated: true, filtered: true };
            }
        }
    }
    const lines = normalized.split("\n");
    const folded = foldRepeatedLines(lines, 4);
    const c = capHeadTailBytes(folded.join("\n"), maxBytes, spillHint);
    const changed = c.truncated || lines.length !== folded.length;
    return { text: c.text, truncated: changed, filtered: changed };
}
