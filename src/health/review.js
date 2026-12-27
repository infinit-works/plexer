/**
 * Decoupled, finding-first qualitative code review (`src/health/review.js`).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { tryRealpath } from "../util/fs.js";
import { parseNodeSpan, resolveSafeRepoFile } from "../util/spans.js";
import {
    classifyZone,
    currentGitSha,
    loadReviewSnapshot,
    normPath,
    saveReviewSnapshot,
    SEVERITY_ORDER,
    VALID_SEVERITIES,
} from "./store.js";

const REVIEW_LENSES = Object.freeze([
    {
        id: "architecture",
        label: "Architecture",
        focus: "Module boundaries, layering violations, hidden coupling, and responsibility cohesion.",
    },
    {
        id: "abstractions",
        label: "Abstractions",
        focus: "Speculative wrappers, premature indirection, leaky APIs, and naming clarity.",
    },
    {
        id: "contracts",
        label: "Contracts & Correctness",
        focus: "Error semantics, edge-case invariants, concurrency/state races, and data contracts.",
    },
    {
        id: "security",
        label: "Security",
        focus: "Untrusted input validation, command/SQL injection, path traversal, and secret handling.",
    },
    {
        id: "testing",
        label: "Testing",
        focus: "Behavioral test coverage, failure-mode assertions, and brittle over-mocking.",
    },
]);
const REVIEW_LENS_IDS = new Set(REVIEW_LENSES.map((l) => l.id));
const FILE_LEVEL_NODE_KINDS = new Set(["file", "doc", "manifest", "workflow", "config", "web"]);
const MAX_REVIEW_FILE_BYTES = 10 * 1024 * 1024;

export function prepareHealthReview(repoRoot, graph, { diffFiles = null, maxFiles = 20, lenses = null } = {}) {
    const activeLenses =
        Array.isArray(lenses) && lenses.length > 0 ? REVIEW_LENSES.filter((l) => lenses.includes(l.id)) : REVIEW_LENSES;
    const symbolsByFile = new Map();
    for (const n of graph?.nodes ?? []) {
        if (!n?.path || n.kind === "file" || !n.name) continue;
        const p = normPath(n.path);
        let list = symbolsByFile.get(p);
        if (!list) symbolsByFile.set(p, (list = []));
        list.push({ name: n.name, kind: n.kind, span: n.span || "" });
    }
    let targetFiles = [];
    if (Array.isArray(diffFiles) && diffFiles.length > 0) {
        for (const df of diffFiles) {
            if (!df || df.status === "deleted") continue;
            const p = normPath(df.path);
            if (classifyZone(p) === "vendor" || classifyZone(p) === "generated") continue;
            targetFiles.push({ file: p, status: df.status, symbols: (symbolsByFile.get(p) ?? []).slice(0, 12) });
        }
    } else {
        const fanIn = new Map();
        for (const e of graph?.edges ?? []) {
            if (e.relation === "imports" && (!e.confidence || e.confidence === "extracted"))
                fanIn.set(e.target, (fanIn.get(e.target) || 0) + 1);
        }
        targetFiles = (graph?.nodes ?? [])
            .filter((n) => n.kind === "file" && classifyZone(n.path) === "production")
            .map((n) => ({ file: normPath(n.path), fanIn: fanIn.get(n.id) || 0, loc: parseNodeSpan(n)?.end ?? 0 }))
            .sort((a, b) => b.fanIn - a.fanIn || b.loc - a.loc)
            .slice(0, maxFiles)
            .map((item) => ({ ...item, symbols: (symbolsByFile.get(item.file) ?? []).slice(0, 12) }));
    }

    const schemaExample = JSON.stringify(
        {
            findings: [
                {
                    lens: "contracts",
                    severity: "high",
                    file: targetFiles[0]?.file ?? "src/example.js",
                    line: 12,
                    endLine: 24,
                    symbol: targetFiles[0]?.symbols?.[0]?.name ?? "exampleFn",
                    message: "Describe the concrete defect and its impact.",
                    suggestion: "Describe the concrete minimal fix.",
                },
            ],
        },
        null,
        2,
    );

    const promptLines = [
        "# Plexer Qualitative Review (5 Orthogonal Lenses)",
        "",
        "Inspect the target files below and report ONLY concrete, evidence-backed findings.",
        "Every finding MUST cite a real repo file, valid 1-based line span, and real symbol name (if applicable).",
        "Qualitative findings are reported alongside — never blended into — the deterministic Objective Score.",
        "",
        "## Lenses",
        ...activeLenses.map((l) => `- **${l.id}**: ${l.focus}`),
        "",
        `## Target Files (${targetFiles.length})`,
        ...targetFiles.map((t) => {
            const syms = [...new Set(t.symbols.map((s) => s.name))].slice(0, 6).join(", ");
            return `- ${t.file}${t.loc ? ` (${t.loc}L, ←${t.fanIn ?? 0})` : ""}${syms ? ` — ${syms}` : ""}`;
        }),
        "",
        "## Output JSON Schema (save and import via `plexer health review --import <file>`)",
        "```json",
        schemaExample,
        "```",
    ];
    return {
        mode: "prepare",
        scope: diffFiles ? "diff" : "repo",
        lenses: activeLenses,
        targets: targetFiles,
        prompt: `${promptLines.join("\n")}\n`,
    };
}

function parseReviewInput(absRoot, realRoot, rawInput, { fromStdin, isPayload }) {
    if (rawInput && typeof rawInput === "object") return { parsed: rawInput };
    if (typeof rawInput !== "string") return { error: "No review JSON payload provided." };
    const trimmed = rawInput.trim();
    if (!trimmed) return { error: "Review JSON payload is empty." };
    let jsonText = trimmed;
    if (!fromStdin && !isPayload && !trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, trimmed, { allowDot: true, noSymlinks: true });
        let st = null;
        try {
            st = safe && existsSync(safe.realFile) ? statSync(safe.realFile) : null;
        } catch {
            st = null;
        }
        if (!st?.isFile()) return { error: `Review file not found or outside repository root: ${trimmed}` };
        if (st.size > MAX_REVIEW_FILE_BYTES)
            return { error: `Review file exceeds ${MAX_REVIEW_FILE_BYTES} byte limit: ${trimmed}` };
        jsonText = readFileSync(safe.realFile, "utf8");
    }
    try {
        return { parsed: JSON.parse(jsonText) };
    } catch (err) {
        return { error: `Invalid review JSON: ${err.message}` };
    }
}

export function importHealthReview(
    repoRoot,
    contextDir,
    graph,
    rawInput,
    { fromStdin = false, isPayload = false } = {},
) {
    const absRoot = resolve(repoRoot),
        realRoot = tryRealpath(absRoot) || absRoot;
    const { parsed, error } = parseReviewInput(absRoot, realRoot, rawInput, { fromStdin, isPayload });
    if (error) return { ok: false, mode: "import", error, accepted: [], rejected: [] };
    const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : null;
    if (!rawList)
        return {
            ok: false,
            mode: "import",
            error: "Review JSON must be an array or `{ findings: [...] }`.",
            accepted: [],
            rejected: [],
        };

    const indexedFiles = new Set(),
        symbolsByFile = new Map(),
        lineCountCache = new Map();
    for (const n of graph?.nodes ?? []) {
        if (!n?.path) continue;
        const p = normPath(n.path);
        if (FILE_LEVEL_NODE_KINDS.has(n.kind)) indexedFiles.add(p);
        else if (n.name) {
            let set = symbolsByFile.get(p);
            if (!set) symbolsByFile.set(p, (set = new Set()));
            set.add(n.name);
            if (n.owner) set.add(`${n.owner}.${n.name}`);
            if (n.id) set.add(n.id);
        }
    }
    const getFileLineCount = (relFile) => {
        if (lineCountCache.has(relFile)) return lineCountCache.get(relFile);
        if (indexedFiles.size > 0 && !indexedFiles.has(relFile)) {
            lineCountCache.set(relFile, null);
            return null;
        }
        const safe = resolveSafeRepoFile(absRoot, realRoot, relFile, { allowDot: true, noSymlinks: true });
        let cnt = null;
        try {
            if (safe && existsSync(safe.realFile)) {
                const st = statSync(safe.realFile);
                if (st.isFile() && st.size <= MAX_REVIEW_FILE_BYTES)
                    cnt = readFileSync(safe.realFile, "utf8").split(/\r?\n/).length;
            }
        } catch {
            cnt = null;
        }
        lineCountCache.set(relFile, cnt);
        return cnt;
    };

    const accepted = [],
        rejected = [];
    for (let i = 0; i < rawList.length; i++) {
        const item = rawList[i];
        const reject = (reason) =>
            rejected.push({ index: i, ...(item && typeof item === "object" ? { item } : {}), reason });
        if (!item || typeof item !== "object") {
            reject("Finding must be an object.");
            continue;
        }
        const lens = String(item.lens || "")
            .toLowerCase()
            .trim();
        if (!REVIEW_LENS_IDS.has(lens)) {
            reject(`Invalid lens "${item.lens}" — must be one of: ${[...REVIEW_LENS_IDS].join(", ")}.`);
            continue;
        }
        const severity = String(item.severity || "medium")
            .toLowerCase()
            .trim();
        if (!VALID_SEVERITIES.has(severity)) {
            reject(`Invalid severity "${item.severity}".`);
            continue;
        }
        const file = normPath(item.file || "");
        const maxLines = file ? getFileLineCount(file) : null;
        if (!file || maxLines === null) {
            reject(`File "${file}" does not exist in repository.`);
            continue;
        }
        const line = Number(item.line ?? item.startLine ?? 0),
            endLine = Number(item.endLine ?? line);
        if (
            !Number.isInteger(line) ||
            line < 1 ||
            line > maxLines ||
            !Number.isInteger(endLine) ||
            endLine < line ||
            endLine > maxLines
        ) {
            reject(`Span L${line}-L${endLine} out of range for ${file} (1..${maxLines}).`);
            continue;
        }
        const symbol = item.symbol ? String(item.symbol).trim() : null;
        if (symbol && !symbolsByFile.get(file)?.has(symbol)) {
            reject(`Symbol "${symbol}" not found in indexed graph_nodes for ${file}.`);
            continue;
        }
        const message = String(item.message || "").trim();
        if (message.length < 6) {
            reject("Finding message is missing or too short.");
            continue;
        }
        accepted.push({
            lens,
            severity,
            file,
            line,
            endLine,
            symbol,
            message,
            suggestion: item.suggestion ? String(item.suggestion).trim() : null,
            verified: true,
        });
    }

    accepted.sort(
        (a, b) =>
            (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0) ||
            a.lens.localeCompare(b.lens) ||
            a.file.localeCompare(b.file) ||
            a.line - b.line,
    );
    const byLens = Object.fromEntries(REVIEW_LENSES.map((l) => [l.id, 0]));
    for (const f of accepted) byLens[f.lens] = (byLens[f.lens] || 0) + 1;
    const snapshot = {
        createdAt: Date.now(),
        gitSha: currentGitSha(absRoot),
        verified: true,
        acceptedCount: accepted.length,
        rejectedCount: rejected.length,
        byLens,
        findings: accepted,
    };
    if (rawList.length > 0 && accepted.length === 0) {
        return {
            ok: false,
            mode: "import",
            error: `All ${rejected.length} review finding(s) were rejected during graph verification.`,
            ...snapshot,
            rejected,
        };
    }
    if (contextDir && (accepted.length > 0 || rejected.length === 0)) saveReviewSnapshot(contextDir, snapshot);
    return { ok: true, mode: "import", ...snapshot, rejected };
}

export function getLatestHealthReview(contextDir) {
    const snap = loadReviewSnapshot(contextDir);
    if (!snap)
        return {
            mode: "show",
            present: false,
            lenses: REVIEW_LENSES,
            acceptedCount: 0,
            byLens: Object.fromEntries(REVIEW_LENSES.map((l) => [l.id, 0])),
            findings: [],
        };
    return { mode: "show", present: true, lenses: REVIEW_LENSES, ...snap };
}
