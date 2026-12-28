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

const MONTHS = {
    jan: "01",
    feb: "02",
    mar: "03",
    apr: "04",
    may: "05",
    jun: "06",
    jul: "07",
    aug: "08",
    sep: "09",
    oct: "10",
    nov: "11",
    dec: "12",
};

const DIFF_META_SKIP_RE =
    /^(?:index [0-9a-f]+\.\.[0-9a-f]+|--- (?:"?a\/|\/dev\/null)|\+\+\+ (?:"?b\/|\/dev\/null)|new file mode |old mode |new mode |deleted file mode )/;

function compactGitDate(raw) {
    const s = String(raw || "").trim();
    const iso = /^(\d{4}-\d{2}-\d{2})\b/.exec(s);
    if (iso) return iso[1];
    const rfc = /^(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2})\s+\d{2}:\d{2}:\d{2}\s+(\d{4})\b/.exec(s);
    if (rfc) {
        const mm = MONTHS[rfc[1].toLowerCase()];
        if (mm) return `${rfc[3]}-${mm}-${rfc[2].padStart(2, "0")}`;
    }
    return s.slice(0, 16);
}

function compactGitAuthor(raw) {
    const name = String(raw || "")
        .replace(/\s*<[^>]*>\s*$/, "")
        .trim();
    return name || String(raw || "").trim();
}

/** Compresses verbose `commit <sha> / Author / Date / subject` blocks into 1-line headers without dropping bodies or diffs. */
function compactCommitHeaders(lines) {
    const out = [];
    let compacted = 0;
    for (let i = 0; i < lines.length; ) {
        const cm = /^commit\s+([0-9a-f]{7,40})(?:\s+\(([^)]+)\))?\s*$/.exec(lines[i]);
        if (!cm) {
            out.push(lines[i++]);
            continue;
        }
        const shortSha = cm[1].slice(0, 8);
        const refs = cm[2] ? ` (${cm[2]})` : "";
        let j = i + 1;
        let author = "";
        let date = "";
        let sawHeaderField = false;
        while (j < lines.length) {
            const ln = lines[j];
            if (ln.startsWith("Author:")) {
                author = compactGitAuthor(ln.slice(7));
                sawHeaderField = true;
                j++;
            } else if (ln.startsWith("Date:") || ln.startsWith("AuthorDate:")) {
                if (!date) date = compactGitDate(ln.slice(ln.indexOf(":") + 1));
                sawHeaderField = true;
                j++;
            } else if (/^(?:Merge|Commit|CommitDate):/.test(ln)) {
                sawHeaderField = true;
                j++;
            } else {
                break;
            }
        }
        if (!sawHeaderField) {
            out.push(lines[i++]);
            continue;
        }
        compacted++;
        while (j < lines.length && lines[j].trim() === "") j++;
        let subject = "";
        if (j < lines.length && lines[j].startsWith("    ")) {
            subject = lines[j].trim();
            j++;
        }
        const meta = [date, author].filter(Boolean).join(", ");
        const head = `${shortSha}${meta ? ` (${meta})` : ""}${refs}${subject ? `: ${subject}` : ""}`;
        out.push(head);
        while (j < lines.length && (lines[j].startsWith("    ") || lines[j].trim() === "")) {
            if (lines[j].startsWith("    ")) out.push(`  ${lines[j].trim()}`);
            j++;
        }
        i = j;
    }
    return { lines: out, compacted };
}

/** Keeps 3 unchanged context lines around every +/- change inside a hunk, collapsing long unchanged runs. */
function collapseExcessDiffContext(lines, keepContext = 3) {
    const out = [];
    let inHunk = false;
    let ctxRun = [];
    let hasPrevChangeInHunk = false;
    const flushCtx = (hasNextChange) => {
        if (ctxRun.length === 0) return;
        const limit = hasPrevChangeInHunk && hasNextChange ? keepContext * 2 + 1 : keepContext + 1;
        if (ctxRun.length <= limit) {
            out.push(...ctxRun);
        } else if (hasPrevChangeInHunk && hasNextChange) {
            const omitted = ctxRun.length - keepContext * 2;
            out.push(
                ...ctxRun.slice(0, keepContext),
                `  … (${omitted} unchanged lines)`,
                ...ctxRun.slice(-keepContext),
            );
        } else if (hasNextChange) {
            const omitted = ctxRun.length - keepContext;
            out.push(`  … (${omitted} unchanged lines)`, ...ctxRun.slice(-keepContext));
        } else {
            const omitted = ctxRun.length - keepContext;
            out.push(...ctxRun.slice(0, keepContext), `  … (${omitted} unchanged lines)`);
        }
        ctxRun = [];
    };

    for (const line of lines) {
        if (line.startsWith("=== ") || line.startsWith("diff --git ")) {
            flushCtx(false);
            inHunk = false;
            hasPrevChangeInHunk = false;
            out.push(line);
        } else if (line.startsWith("@@ ")) {
            flushCtx(false);
            inHunk = true;
            hasPrevChangeInHunk = false;
            out.push(line);
        } else if (inHunk && line.startsWith(" ")) {
            ctxRun.push(line);
        } else if (inHunk && (line.startsWith("+") || line.startsWith("-"))) {
            flushCtx(true);
            hasPrevChangeInHunk = true;
            out.push(line);
        } else {
            flushCtx(false);
            inHunk = false;
            hasPrevChangeInHunk = false;
            out.push(line);
        }
    }
    flushCtx(false);
    return out;
}

function stripDiffHeadersAndCollectStats(lines) {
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
    for (const line of lines) {
        if (line.startsWith("diff --git ")) {
            flush();
            const m = /^diff --git (?:"a\/(?:\\.|[^"\\])*"|a\/\S+) (?:"b\/((?:\\.|[^"\\])*)"|b\/(.+))$/.exec(line);
            curFile = m ? (m[1] ?? m[2]) : line.slice(11);
            cleaned.push(`=== ${curFile} ===`);
        } else if (!DIFF_META_SKIP_RE.test(line)) {
            if (line.startsWith("+") && !line.startsWith("+++")) added++;
            else if (line.startsWith("-") && !line.startsWith("---")) removed++;
            cleaned.push(line);
        }
    }
    flush();
    return { lines: collapseExcessDiffContext(cleaned), fileStats };
}

function filterGitDiff(normalized, maxBytes, spillHint) {
    const { lines: headerCompacted } = compactCommitHeaders(normalized.split("\n"));
    const { lines: cleaned, fileStats } = stripDiffHeadersAndCollectStats(headerCompacted);
    const compact = cleaned.join("\n");
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) {
        return { text: compact, truncated: false, filtered: compact.length < normalized.length };
    }
    const statHeader =
        fileStats.length > 0
            ? [
                  `[plexer exec · git diff · ${fileStats.length} files, ${Buffer.byteLength(normalized, "utf8")}B raw -> stat + bounded hunks]`,
                  ...fileStats.slice(0, 40).map((f) => `  ${f.file} (+${f.added}/-${f.removed})`),
                  ...(fileStats.length > 40 ? [`  … +${fileStats.length - 40} more files`] : []),
                  "",
              ].join("\n")
            : "";
    const headerBytes = Buffer.byteLength(statHeader, "utf8");
    if (!statHeader || headerBytes >= maxBytes - 64) {
        const capped = capHeadTailBytes(statHeader + compact, maxBytes, spillHint);
        return { text: capped.text, truncated: true, filtered: true };
    }
    const bodyCap = capHeadTailBytes(compact, Math.max(64, maxBytes - headerBytes), spillHint);
    return { text: statHeader + bodyCap.text, truncated: true, filtered: true };
}

function filterGitLog(normalized, maxBytes, spillHint) {
    const rawLines = normalized.split("\n");
    const { lines: headerCompacted, compacted } = compactCommitHeaders(rawLines);
    const hasDiff = headerCompacted.some((l) => l.startsWith("diff --git "));
    const processed = hasDiff ? stripDiffHeadersAndCollectStats(headerCompacted).lines : headerCompacted;
    const compact = processed.join("\n");
    const filtered = compacted > 0 || hasDiff;
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) {
        return { text: compact, truncated: false, filtered: filtered && compact.length < normalized.length };
    }
    const c = capHeadTailBytes(compact, maxBytes, spillHint);
    return { text: c.text, truncated: c.truncated, filtered: filtered || c.truncated };
}

export function filterGitOutput(cmd, normalized, { maxBytes = 6000, spillHint = "" } = {}) {
    const sub = detectGitSubcommand(cmd);
    if (sub === "status") return filterGitStatus(normalized, maxBytes, spillHint);
    if (sub === "diff" || sub === "show") return filterGitDiff(normalized, maxBytes, spillHint);
    if (sub === "log") return filterGitLog(normalized, maxBytes, spillHint);
    const c = capHeadTailBytes(normalized, maxBytes, spillHint);
    return { text: c.text, truncated: c.truncated, filtered: c.truncated };
}
