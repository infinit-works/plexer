import { capHeadTailBytes, foldRepeatedLines, stripLeadingCmdWrappers } from "./ansi.js";
import { CARGO_PROGRESS_RE, collapseExtraBlanks, RUSTC_FOOTER_RE } from "./tests.js";

const LINT_BUILD_RE =
    /^(?:tsc\b|eslint\b|biome\b|selene\b|stylua\b|luau-lsp\b|ruff\b|mypy\b|flake8\b|pylint\b|cargo\s+(?:check|clippy|build)\b|go\s+(?:build|vet)\b|npm\s+(?:install|ci|i|audit|run\s+(?:build|lint|typecheck|check))\b|pnpm\s+(?:install|build|lint)\b|pip\s+install\b)/i;
const PKG_PROGRESS_RE =
    /^(?:Installing\s+\S+|Collecting\s+\S+|Using cached\s+\S+|Requirement already satisfied:|npm http\b|npm notice\b|npm warn\b|added \d+ packages\b|up to date\b|audited \d+ packages\b|found 0 vulnerabilities\b|\[\d+\/\d+\]\s|>\s+\S+@[\d.]+\s+\S+)/;
const DIAG_KEEP_RE = /^\s*(?:error|warning)(?:\[|:|\s)/i;

export const isLintOrBuildCommand = (cmd) => LINT_BUILD_RE.test(stripLeadingCmdWrappers(cmd));

const DIAG_CLUSTER_RE =
    /^(.+?(?:\(\d+,\d+\)|:\d+(?::\d+)?))\s*[:-]?\s*((?:error|warning)\s+(?:TS\d+|E\d+|W\d+|F\d+|[A-Za-z0-9_-]+):\s*.+)$/i;

function clusterRepeatedDiagnostics(lines) {
    if (lines.length < 10) return { lines, clustered: 0 };
    const groups = new Map();
    const order = [];
    for (const line of lines) {
        const m = DIAG_CLUSTER_RE.exec(line);
        if (!m) {
            order.push({ kind: "raw", line });
            continue;
        }
        const loc = m[1].trim();
        const key = m[2]
            .replace(/'([^']*)'|"([^"]*)"/g, (full, sq, dq) => {
                const inner = sq ?? dq ?? "";
                return inner.length > 30 || inner.includes("/") || inner.includes("\\") ? "'…'" : full;
            })
            .trim();
        let g = groups.get(key);
        if (!g) {
            g = { firstLine: line, locs: [loc] };
            groups.set(key, g);
            order.push({ kind: "group", key });
        } else {
            g.locs.push(loc);
        }
    }
    const out = [];
    let clustered = 0;
    for (const item of order) {
        if (item.kind === "raw") {
            out.push(item.line);
            continue;
        }
        const g = groups.get(item.key);
        if (g.locs.length <= 2) {
            out.push(g.firstLine);
            if (g.locs.length === 2) out.push(`  ↳ also at ${g.locs[1]}`);
            continue;
        }
        clustered += g.locs.length - 1;
        const preview = g.locs.slice(1, 5).join(", ");
        const extra = g.locs.length > 5 ? `, +${g.locs.length - 5} more` : "";
        out.push(`${g.firstLine}  [×${g.locs.length}; also: ${preview}${extra}]`);
    }
    return { lines: out, clustered };
}

export function filterLintBuildOutput(normalized, { exitCode = 0, maxBytes = 6000, spillHint = "" } = {}) {
    const lines = normalized.split("\n");
    if (exitCode === 0 && lines.length <= 20 && Buffer.byteLength(normalized, "utf8") <= maxBytes) {
        return { text: normalized, truncated: false, filtered: false };
    }
    const kept = [];
    let dropped = 0;
    for (const line of lines) {
        const isBoilerplate =
            !DIAG_KEEP_RE.test(line) &&
            (CARGO_PROGRESS_RE.test(line) ||
                PKG_PROGRESS_RE.test(line) ||
                (exitCode !== 0 && RUSTC_FOOTER_RE.test(line)));
        if (isBoilerplate) dropped++;
        else kept.push(line);
    }
    const { lines: deduped, clustered } = clusterRepeatedDiagnostics(kept);
    let folded = foldRepeatedLines(deduped, 3);
    if (exitCode !== 0 && dropped > 0) folded = collapseExtraBlanks(folded);
    if (exitCode === 0 && folded.length === 0) {
        return {
            text: `[plexer exec · build/lint OK · ${dropped} progress lines collapsed]\n${lines.slice(-3).join("\n")}`,
            truncated: true,
            filtered: true,
        };
    }
    const notes = [];
    if (dropped > 0) notes.push(`${dropped} progress/noise lines collapsed`);
    if (clustered > 0) notes.push(`${clustered} duplicate diagnostics grouped`);
    const emitHeader = exitCode === 0 ? notes.length > 0 : clustered > 0 || dropped >= 8;
    const header = emitHeader && notes.length > 0 ? `[plexer exec · build/lint · ${notes.join(", ")}]\n` : "";
    const c = capHeadTailBytes(header + folded.join("\n"), maxBytes, spillHint);
    return {
        text: c.text,
        truncated: c.truncated || emitHeader,
        filtered: notes.length > 0 || c.truncated,
    };
}
