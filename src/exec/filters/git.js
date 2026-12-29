import { capHeadTailBytes, stripLeadingCmdWrappers } from "./ansi.js";

const GIT_INSPECT_RE =
    /^git\s+(?:(?:-C|-c|--git-dir|--work-tree)\s+\S+\s+|(?:--no-pager|-P|--paginate|--bare|--literal-pathspecs|--no-optional-locks|--no-replace-objects)\s+|--(?:git-dir|work-tree)=\S+\s+)*(status|diff|log|show|branch|blame|stash)\b/i;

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
const COMMIT_TRAILER_RE =
    /^(?:Signed-off-by|Co-authored-by|Reviewed-by|Acked-by|Tested-by|Reported-by|Suggested-by|Change-Id|Reviewed-on|Cr-Commit-Position|git-svn-id|PiperOrigin-RevId|Differential Revision|Merge-Request):|\(cherry picked from commit [0-9a-f]+\)/i;
const MERGE_SUBJECT_RE = /^Merge (?:pull request|branch|remote-tracking branch|tag)\b/i;
const LOCKFILE_OR_GENERATED_RE =
    /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|composer\.lock|Gemfile\.lock|flake\.lock|bun\.lockb?|Podfile\.lock|Pipfile\.lock|mix\.lock|pubspec\.lock|gradle\.lockfile|packages\.lock\.json)$|\.(?:min\.js|min\.css|snap|map|pb\.go|generated\.[a-z0-9]+)$/i;
const LOCKFILE_COLLAPSE_MIN_LINES = 12;

function compactGitDate(raw) {
    const s = String(raw || "").trim();
    const iso = /^(\d{4}-\d{2}-\d{2})\b/.exec(s);
    if (iso) return iso[1];
    const rfc = /^(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2})\s+\d{2}:\d{2}:\d{2}\s+(\d{4})\b/.exec(s);
    if (rfc) {
        const mm = MONTHS[rfc[1].toLowerCase()];
        if (mm) return `${rfc[3]}-${mm}-${rfc[2].padStart(2, "0")}`;
    }
    const rfc2822 = /^(?:[A-Za-z]{3},\s+)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\b/.exec(s);
    if (rfc2822) {
        const mm = MONTHS[rfc2822[2].toLowerCase()];
        if (mm) return `${rfc2822[3]}-${mm}-${rfc2822[1].padStart(2, "0")}`;
    }
    return s.slice(0, 16);
}

function compactGitAuthor(raw) {
    const name = String(raw || "")
        .replace(/\s*<[^>]*>\s*$/, "")
        .trim();
    return name || String(raw || "").trim();
}

function isJsonLikePayload(text) {
    const trimmed = String(text ?? "").trim();
    return (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

function parseCommitHeaderFields(lines, startIdx) {
    let j = startIdx;
    let author = "";
    let date = "";
    let isMerge = false;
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
        } else if (ln.startsWith("Merge:")) {
            isMerge = true;
            sawHeaderField = true;
            j++;
        } else if (/^(?:Commit|CommitDate|gpgsig):/.test(ln) || ln.startsWith("gpgsig ")) {
            sawHeaderField = true;
            j++;
            while (j < lines.length && lines[j].startsWith(" ") && !lines[j].startsWith("    ")) j++;
        } else {
            break;
        }
    }
    return { nextIdx: j, author, date, isMerge, sawHeaderField };
}

function collectCommitBodyLines(lines, startIdx, { isMerge, maxBodyLines }) {
    let j = startIdx;
    while (j < lines.length && lines[j].trim() === "") j++;
    let subject = "";
    if (j < lines.length && lines[j].startsWith("    ")) {
        subject = lines[j].trim();
        j++;
    }
    const bodyOut = [];
    const mergeLike = isMerge || MERGE_SUBJECT_RE.test(subject);
    let inPgp = false;
    let stripped = 0;
    while (j < lines.length && (lines[j].startsWith("    ") || lines[j].trim() === "")) {
        if (lines[j].startsWith("    ")) {
            const trimmed = lines[j].trim();
            if (/^-----BEGIN PGP SIGNATURE-----/.test(trimmed)) {
                inPgp = true;
                stripped++;
            } else if (inPgp) {
                if (/^-----END PGP SIGNATURE-----/.test(trimmed)) inPgp = false;
                stripped++;
            } else if (mergeLike || COMMIT_TRAILER_RE.test(trimmed)) {
                stripped++;
            } else if (bodyOut.length < maxBodyLines) {
                bodyOut.push(`  ${trimmed}`);
            } else {
                stripped++;
            }
        }
        j++;
    }
    return { nextIdx: j, subject, bodyOut, stripped };
}

/** Compresses verbose `commit <sha> / Author / Date / subject` blocks, stripping trailers, GPG sigs, and merge noise. */
function compactCommitHeaders(lines, { maxBodyLines = 6 } = {}) {
    const out = [];
    const headerIndices = new Set();
    let compacted = 0;
    for (let i = 0; i < lines.length; ) {
        const cm = /^commit\s+([0-9a-f]{7,40})(?:\s+\(([^)]+)\))?\s*$/.exec(lines[i]);
        if (!cm) {
            out.push(lines[i++]);
            continue;
        }
        const shortSha = cm[1].slice(0, 8);
        const refs = cm[2] ? ` (${cm[2]})` : "";
        const fields = parseCommitHeaderFields(lines, i + 1);
        if (!fields.sawHeaderField) {
            out.push(lines[i++]);
            continue;
        }
        compacted++;
        const body = collectCommitBodyLines(lines, fields.nextIdx, {
            isMerge: fields.isMerge,
            maxBodyLines,
        });
        const meta = [fields.date, fields.author].filter(Boolean).join(", ");
        const head = `${shortSha}${meta ? ` (${meta})` : ""}${refs}${body.subject ? `: ${body.subject}` : ""}`;
        headerIndices.add(out.length);
        out.push(head, ...body.bodyOut);
        i = body.nextIdx;
    }
    return { lines: out, compacted, headerIndices };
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

function flushFileDiffBlock(cleaned, fileStats, cur) {
    if (!cur) return;
    fileStats.push({
        file: cur.file,
        added: cur.added,
        removed: cur.removed,
        binary: cur.isBinary,
    });
    if (cur.isBinary) {
        cleaned.push(`=== ${cur.file} (binary, diff omitted) ===`);
        return;
    }
    if (cur.isLockfile && cur.bodyLines.length > LOCKFILE_COLLAPSE_MIN_LINES) {
        cleaned.push(`=== ${cur.file} (+${cur.added}/-${cur.removed}, lockfile/generated diff omitted) ===`);
        return;
    }
    cleaned.push(`=== ${cur.file} ===`, ...cur.bodyLines);
}

function stripDiffHeadersAndCollectStats(lines, keepContext = 3, headerIndices = null) {
    const cleaned = [],
        fileStats = [];
    let cur = null;
    for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const isCommitBoundary =
            Boolean(headerIndices?.has(idx)) || /^commit\s+[0-9a-f]{7,40}(?:\s+\([^)]+\))?\s*$/.test(line);
        if (line.startsWith("diff --git ")) {
            flushFileDiffBlock(cleaned, fileStats, cur);
            const m = /^diff --git (?:"a\/(?:\\.|[^"\\])*"|a\/\S+) (?:"b\/((?:\\.|[^"\\])*)"|b\/(.+))$/.exec(line);
            const file = m ? (m[1] ?? m[2]) : line.slice(11);
            cur = {
                file,
                added: 0,
                removed: 0,
                isBinary: false,
                isLockfile: LOCKFILE_OR_GENERATED_RE.test(file),
                bodyLines: [],
            };
        } else if (cur && isCommitBoundary) {
            flushFileDiffBlock(cleaned, fileStats, cur);
            cur = null;
            cleaned.push(line);
        } else if (cur) {
            if (line === "GIT binary patch" || /^Binary files\s+.+\s+differ$/.test(line)) {
                cur.isBinary = true;
            } else if (!cur.isBinary && !DIFF_META_SKIP_RE.test(line)) {
                if (line.startsWith("+") && !line.startsWith("+++")) cur.added++;
                else if (line.startsWith("-") && !line.startsWith("---")) cur.removed++;
                cur.bodyLines.push(line);
            }
        } else if (!DIFF_META_SKIP_RE.test(line)) {
            cleaned.push(line);
        }
    }
    flushFileDiffBlock(cleaned, fileStats, cur);
    return { lines: collapseExcessDiffContext(cleaned, keepContext), fileStats };
}

function buildDiffStatHeader(subcmd, fileStats, rawBytes) {
    if (!fileStats.length) return "";
    return [
        `[plexer exec · git ${subcmd} · ${fileStats.length} files, ${rawBytes}B raw -> stat + bounded hunks]`,
        ...fileStats
            .slice(0, 40)
            .map((f) => (f.binary ? `  ${f.file} (binary)` : `  ${f.file} (+${f.added}/-${f.removed})`)),
        ...(fileStats.length > 40 ? [`  … +${fileStats.length - 40} more files`] : []),
        "",
    ].join("\n");
}

function filterGitDiff(normalized, maxBytes, spillHint, subcmd = "diff") {
    const rawBytes = Buffer.byteLength(normalized, "utf8");
    const { lines: headerCompacted, headerIndices } = compactCommitHeaders(normalized.split("\n"), {
        maxBodyLines: 6,
    });
    let { lines: cleaned, fileStats } = stripDiffHeadersAndCollectStats(headerCompacted, 3, headerIndices);
    let compact = cleaned.join("\n");
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) {
        return { text: compact, truncated: false, filtered: compact.length < normalized.length };
    }
    // Retry with tighter 1-line diff context before truncating hunks.
    ({ lines: cleaned, fileStats } = stripDiffHeadersAndCollectStats(headerCompacted, 1, headerIndices));
    compact = cleaned.join("\n");
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) {
        return { text: compact, truncated: false, filtered: compact.length < normalized.length };
    }
    const statHeader = buildDiffStatHeader(subcmd, fileStats, rawBytes);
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
    const { lines: headerCompacted, compacted, headerIndices } = compactCommitHeaders(rawLines, { maxBodyLines: 2 });
    const hasDiff = headerCompacted.some((l) => l.startsWith("diff --git "));
    const diffRes = hasDiff ? stripDiffHeadersAndCollectStats(headerCompacted, 2, headerIndices) : null;
    const processed = diffRes ? diffRes.lines : headerCompacted;
    const compact = processed.join("\n");
    const filtered = compacted > 0 || hasDiff;
    if (Buffer.byteLength(compact, "utf8") <= maxBytes) {
        return { text: compact, truncated: false, filtered: filtered && compact.length < normalized.length };
    }
    if (hasDiff && diffRes?.fileStats?.length) {
        const tighter = stripDiffHeadersAndCollectStats(headerCompacted, 1, headerIndices);
        const tightText = tighter.lines.join("\n");
        if (Buffer.byteLength(tightText, "utf8") <= maxBytes) {
            return { text: tightText, truncated: false, filtered: true };
        }
        const statHeader = buildDiffStatHeader("log", tighter.fileStats, Buffer.byteLength(normalized, "utf8"));
        const headerBytes = Buffer.byteLength(statHeader, "utf8");
        if (statHeader && headerBytes < maxBytes - 64) {
            const bodyCap = capHeadTailBytes(tightText, Math.max(64, maxBytes - headerBytes), spillHint);
            return { text: statHeader + bodyCap.text, truncated: true, filtered: true };
        }
    }
    const c = capHeadTailBytes(compact, maxBytes, spillHint);
    return { text: c.text, truncated: c.truncated, filtered: filtered || c.truncated };
}

export function filterGitOutput(cmd, normalized, { maxBytes = 6000, spillHint = "" } = {}) {
    if (isJsonLikePayload(normalized)) {
        return { text: normalized, truncated: false, filtered: false };
    }
    const sub = detectGitSubcommand(cmd);
    if (sub === "status") return filterGitStatus(normalized, maxBytes, spillHint);
    if (sub === "diff" || sub === "show") return filterGitDiff(normalized, maxBytes, spillHint, sub);
    if (sub === "log") return filterGitLog(normalized, maxBytes, spillHint);
    const c = capHeadTailBytes(normalized, maxBytes, spillHint);
    return { text: c.text, truncated: c.truncated, filtered: c.truncated };
}
