import { capHeadTailBytes, stripLeadingCmdWrappers } from "./ansi.js";

const GIT_INSPECT_RE =
    /^git\s+(?:(?:-C|-c|--git-dir|--work-tree)\s+\S+\s+|(?:--no-pager|--bare|--literal-pathspecs|--no-optional-locks)\s+|--(?:git-dir|work-tree)=\S+\s+)*(status|diff|log|show|branch|blame|stash)\b/i;

export function detectGitSubcommand(cmd) {
    const m = GIT_INSPECT_RE.exec(stripLeadingCmdWrappers(cmd));
    return m ? m[1].toLowerCase() : null;
}

function filterGitStatus(normalized, maxBytes, spillHint) {
    const lines = normalized.split("\n");
    if (lines.length <= 40 && Buffer.byteLength(normalized, "utf8") <= maxBytes) {
        return { text: normalized, truncated: false, filtered: false };
    }
    const headerLines = [];
    const byDir = new Map();
    let grouped = 0;
    for (const line of lines) {
        const m =
            /^([?MADRCU!][ ?MADRCU!]| [?MADRCU!])\s+(.+)$/.exec(line) ||
            /^(\t(?:modified|new file|deleted|renamed|copied|both modified|both added|deleted by us|deleted by them):\s+|\t)(\S.*)$/.exec(
                line,
            );
        if (
            !m ||
            /^(?:On branch|Your branch|Changes |Untracked |## )/.test(line) ||
            (headerLines.length < 25 && lines.length <= 60)
        ) {
            headerLines.push(line);
            continue;
        }
        const pathPart = m[2].trim();
        const dir = pathPart.includes("/") ? `${pathPart.split("/").slice(0, 2).join("/")}/` : "(root)";
        if (!byDir.has(dir)) byDir.set(dir, []);
        byDir.get(dir).push(line.trim());
        grouped++;
    }
    if (grouped === 0) {
        const c = capHeadTailBytes(normalized, maxBytes, spillHint);
        return { text: c.text, truncated: c.truncated, filtered: c.truncated };
    }
    const out = [...headerLines];
    for (const [dir, items] of [...byDir.entries()].sort((a, b) => b[1].length - a[1].length)) {
        if (items.length <= 4) for (const it of items) out.push(`  ${it}`);
        else out.push(`  ${dir} (${items.length} files): ${items.slice(0, 3).join(", ")}, … +${items.length - 3} more`);
    }
    const c = capHeadTailBytes(
        `[plexer exec · git status · ${grouped} entries grouped]\n${out.join("\n")}`,
        maxBytes,
        spillHint,
    );
    return { text: c.text, truncated: true, filtered: true };
}

function filterGitDiff(normalized, maxBytes, spillHint) {
    const cleaned = [],
        fileStats = [];
    let curFile = null,
        added = 0,
        removed = 0;
    const flush = () => {
        if (curFile) fileStats.push({ file: curFile, added, removed });
        curFile = null;
        added = 0;
        removed = 0;
    };
    for (const line of normalized.split("\n")) {
        if (line.startsWith("diff --git ")) {
            flush();
            const m = /^diff --git (?:"a\/(?:\\.|[^"\\])*"|a\/\S+) (?:"b\/((?:\\.|[^"\\])*)"|b\/(.+))$/.exec(line);
            curFile = m ? (m[1] ?? m[2]) : line.slice(11);
            cleaned.push(`=== ${curFile} ===`);
        } else if (
            !/^(?:index [0-9a-f]+\.\.[0-9a-f]+|--- (?:"?a\/|\/dev\/null)|\+\+\+ (?:"?b\/|\/dev\/null)|new file mode |old mode |new mode )/.test(
                line,
            )
        ) {
            if (line.startsWith("+") && !line.startsWith("+++")) added++;
            else if (line.startsWith("-") && !line.startsWith("---")) removed++;
            cleaned.push(line);
        }
    }
    flush();
    const compact = cleaned.join("\n");
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) {
        return { text: compact, truncated: false, filtered: compact.length < normalized.length };
    }
    const statHeader = [
        `[plexer exec · git diff · ${fileStats.length} files, ${Buffer.byteLength(normalized, "utf8")}B raw -> stat + bounded hunks]`,
        ...fileStats.slice(0, 40).map((f) => `  ${f.file} (+${f.added}/-${f.removed})`),
        ...(fileStats.length > 40 ? [`  … +${fileStats.length - 40} more files`] : []),
        "",
    ].join("\n");
    const headerBytes = Buffer.byteLength(statHeader, "utf8");
    if (headerBytes >= maxBytes - 64) {
        const capped = capHeadTailBytes(statHeader + compact, maxBytes, spillHint);
        return { text: capped.text, truncated: true, filtered: true };
    }
    const bodyCap = capHeadTailBytes(compact, Math.max(64, maxBytes - headerBytes), spillHint);
    return { text: statHeader + bodyCap.text, truncated: true, filtered: true };
}

export function filterGitOutput(cmd, normalized, { maxBytes = 6000, spillHint = "" } = {}) {
    const sub = detectGitSubcommand(cmd);
    if (sub === "status") return filterGitStatus(normalized, maxBytes, spillHint);
    if (sub === "diff" || sub === "show") return filterGitDiff(normalized, maxBytes, spillHint);
    const c = capHeadTailBytes(normalized, maxBytes, spillHint);
    return { text: c.text, truncated: c.truncated, filtered: c.truncated };
}
