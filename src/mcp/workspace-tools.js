/**
 * Workspace-federated MCP tool handlers (`src/mcp/workspace-tools.js`).
 */
import { join } from "node:path";
import { readWorkspaceMeta } from "../context/workspace-path.js";
import { invalidateEditedSpans } from "../util/spans.js";
import { capHealthSarif, capMcpBytes, MCP_HEALTH_MAX_BYTES, runSingleHealthTool } from "./health-tool.js";

let workspaceModPromise;
const getWorkspaceMod = () => (workspaceModPromise ??= import("../workspace/workspace.js"));

export const WORKSPACE_BATCH_OP_TO_TOOL = {
    ask: "plexer_find_code", find: "plexer_find_code", read: "plexer_read", view: "plexer_read",
    skeleton: "plexer_file_api", callers: "plexer_trace_calls", callees: "plexer_trace_calls",
    trace: "plexer_trace",
    grep: "plexer_find_all", map: "plexer_repo_map", blast: "plexer_blast",
    health: "plexer_health", dossier: "plexer_dossier", freshness: "plexer_check_freshness",
};

function resolveMatchedChildPath(ws, rawTarget) {
    const childPaths = (ws?.children ?? []).map((c) => (typeof c === "string" ? c : c?.path)).filter(Boolean).sort((a, b) => b.length - a.length);
    return childPaths.find((p) => rawTarget === p || rawTarget.startsWith(`${p}/`)) ?? null;
}

async function resolveWorkspaceChildren(root, dirOverride) {
    const ws = readWorkspaceMeta(root, dirOverride);
    if (ws?.children?.length) return ws.children;
    return (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride).loaded.map((l) => l.child);
}

async function collectWorkspacePaths(root, dirOverride) {
    const paths = [];
    for (const { graph, child } of (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride).loaded) {
        const seen = new Set();
        for (const n of graph.nodes) if (n.path && !seen.has(n.path)) { seen.add(n.path); paths.push(`${child}/${n.path}`); }
    }
    return paths.sort();
}

async function tryWorkspaceFoldRead(root, dirOverride, specs, args, seenSpans, deps) {
    if (args.fold !== true) return null;
    const ws = readWorkspaceMeta(root, dirOverride), groups = new Map(), matchedChildren = new Set();
    for (const rawSpec of specs) {
        const filePart = stripWorkspaceSpanSuffix(rawSpec);
        const childPath = resolveMatchedChildPath(ws, filePart);
        if (!childPath) return null;
        matchedChildren.add(childPath);
        const strip = (s) => (s.startsWith(`${childPath}/`) ? s.slice(childPath.length + 1) : s);
        const groupKey = `${childPath}\0${strip(filePart)}`;
        let entry = groups.get(groupKey);
        if (!entry) groups.set(groupKey, (entry = { childPath, innerSpecs: [] }));
        entry.innerSpecs.push(strip(rawSpec));
    }
    if (groups.size === 0) return null;
    if (groups.size === 1) {
        const [only] = groups.values();
        return deps.callSingleTool(join(root, only.childPath), "plexer_read", { ...args, spans: only.innerSpecs }, undefined, seenSpans);
    }
    const multiChild = matchedChildren.size > 1, chunks = [];
    let okCount = 0;
    for (const { childPath, innerSpecs } of groups.values()) {
        const res = await deps.callSingleTool(join(root, childPath), "plexer_read", { ...args, spans: innerSpecs }, undefined, seenSpans);
        if (!res.isError) okCount++;
        const text = String(res.text ?? "").trimEnd();
        chunks.push(multiChild ? `## ${childPath}/\n${text}` : text);
    }
    return { text: deps.capMcpText(`${chunks.join("\n\n")}\n`, args.full === true ? 24000 : 12000), isError: okCount === 0 };
}

async function workspaceRead(root, dirOverride, args, seenSpans, deps) {
    const specs = deps.parseCommaOrArrayList(args.spans ?? args.file);
    if (specs.length === 0) return { text: "plexer_read requires spans", isError: true };
    const folded = await tryWorkspaceFoldRead(root, dirOverride, specs, args, seenSpans, deps);
    if (folded) return folded;
    const [{ federateRead }, { formatReadSpans }, { suggestClosestFiles }] = await Promise.all([getWorkspaceMod(), deps.importMod("readSpans"), deps.importMod("textHelpers")]);
    const isFull = args.full === true;
    const r = federateRead(root, dirOverride, specs, {
        full: isFull,
        callers: args.include_callers === true,
        ...(seenSpans?._readSnapshots ? { readSnapshots: seenSpans._readSnapshots, sessionTurn: seenSpans._readTurnState?.turn ?? 0 } : {}),
    });
    if (r.blocks.some((b) => b.error && !b.error.includes("did you mean:"))) {
        const wsPaths = await collectWorkspacePaths(root, dirOverride);
        for (const b of r.blocks) {
            if (!b.error || b.error.includes("did you mean:") || b.error.includes("sensitive")) continue;
            const hints = suggestClosestFiles(String(b.spec ?? "").split(":")[0], wsPaths, 3);
            if (hints.length) b.error = `${b.error} — did you mean: ${hints.join(", ")}?`;
        }
    }
    deps.applyReadSeenSpans(r, seenSpans, isFull, root);
    const rawText = formatReadSpans(r), text = isFull ? deps.capMcpText(rawText, 24000) : deps.capMcpText(rawText);
    deps.commitReadSeenSpans(r, seenSpans, isFull, root, text, rawText);
    return { text, isError: r.blocks.length > 0 && r.blocks.every((b) => Boolean(b.error)) };
}

async function workspaceFileApi(root, dirOverride, args, _seenSpans, deps) {
    const files = deps.parseCommaOrArrayList(args.file);
    if (files.length === 0) return { text: "plexer_file_api requires a file", isError: true };
    const [{ federateSkeleton }, { formatSkeleton }, { suggestClosestFiles }] = await Promise.all([getWorkspaceMod(), deps.importMod("skeleton"), deps.importMod("textHelpers")]);
    const results = files.map((f) => federateSkeleton(root, dirOverride, f, { allMatches: Boolean(args.all_matches) }));
    const needsHints = (r) => !r.entries?.length && r.note && !r.note.includes("ambiguous") && !r.note.includes("did you mean:");
    if (results.some(needsHints)) {
        const wsPaths = await collectWorkspacePaths(root, dirOverride);
        for (const r of results) if (needsHints(r)) {
            const hints = suggestClosestFiles(r.file, wsPaths, 3);
            if (hints.length) r.note = `${r.note} — did you mean: ${hints.join(", ")}?`;
        }
    }
    const text = results.length === 1 ? formatSkeleton(results[0]) : `${results.map((r) => formatSkeleton(r).trimEnd()).join("\n\n")}\n`;
    return { text: deps.capMcpText(text), isError: results.every((r) => !r.entries?.length && Boolean(r.note || r.error)) };
}

async function workspaceTraceCalls(root, dirOverride, args, seenSpans, deps) {
    const symbols = deps.parseCommaOrArrayList(args.symbol ?? args.file);
    if (symbols.length === 0) return { text: "plexer_trace_calls requires a symbol", isError: true };
    const parsedDepth = deps.resolveTraceDepth(args.depth, 1);
    if (parsedDepth.error) return { text: parsedDepth.error, isError: true };
    const wsMod = await getWorkspaceMod();
    const shownTargetSpans = seenSpans ? [] : null, isFull = args.full === true, direction = args.direction === "out" ? "out" : "in";
    const { text, found } = wsMod.federateCallers(root, dirOverride, symbols.length === 1 ? symbols[0] : symbols, {
        direction, depth: parsedDepth.depth, links: typeof args.links === "boolean" ? args.links : (direction === "in" || args.mode === "impact"),
        transitive: true, source: isFull ? true : args.source !== false, full: isFull, in: deps.optIn(args),
        seenSpans: isFull ? null : seenSpans, shownTargetSpans,
    });
    const finalText = deps.capMcpText(text);
    deps.commitShownTargetSpans(seenSpans, shownTargetSpans, finalText, text, root);
    if (!found && !text.includes("did you mean:")) {
        const { suggestNearTargets } = await deps.importMod("textHelpers");
        const hints = new Set();
        for (const { graph } of wsMod.loadWorkspaceGraphs(root, dirOverride).loaded) {
            for (const sym of symbols) for (const cand of suggestNearTargets(graph, sym, undefined, 3)) {
                hints.add(cand);
                if (hints.size >= 3) break;
            }
            if (hints.size >= 3) break;
        }
        if (hints.size) return { text: `${text.trimEnd()} — did you mean: ${[...hints].join(", ")}?\n`, isError: true };
    }
    return { text: finalText, isError: !found };
}

function capWorkspaceHealthJson(repos, maxBytes = MCP_HEALTH_MAX_BYTES) {
    for (const indent of [2, 0]) {
        const s = `${JSON.stringify({ workspace: true, repos }, null, indent || undefined)}\n`;
        if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
    }
    const names = Object.keys(repos);
    const trimmed = Object.fromEntries(names.map((n) => {
        const e = repos[n];
        return [n, e && typeof e === "object" && Array.isArray(e.findings)
            ? { ...e, findings: [], truncated: true, totalFindings: e.totalFindings ?? e.findings.length, omittedFindings: e.totalFindings ?? e.findings.length }
            : e];
    }));
    if (Buffer.byteLength(`${JSON.stringify({ workspace: true, truncated: true, repos: trimmed })}\n`, "utf8") <= maxBytes) {
        const work = structuredClone(trimmed), indices = Object.fromEntries(names.map((n) => [n, 0]));
        for (let added = true; added;) {
            added = false;
            for (const n of names) {
                const orig = repos[n]?.findings;
                if (!Array.isArray(orig) || indices[n] >= orig.length) continue;
                work[n].findings.push(orig[indices[n]]);
                work[n].omittedFindings = Math.max(0, (work[n].totalFindings ?? orig.length) - work[n].findings.length);
                if (Buffer.byteLength(`${JSON.stringify({ workspace: true, truncated: true, repos: work })}\n`, "utf8") <= maxBytes) { indices[n]++; added = true; }
                else { work[n].findings.pop(); work[n].omittedFindings = Math.max(0, (work[n].totalFindings ?? orig.length) - work[n].findings.length); }
            }
        }
        return `${JSON.stringify({ workspace: true, truncated: true, repos: work })}\n`;
    }
    const summaries = Object.fromEntries(names.map((n) => [n, { mode: repos[n]?.mode ?? "health", score: repos[n]?.score?.objective ?? null, activeCount: repos[n]?.score?.activeCount ?? null, failed: Boolean(repos[n]?.failCheck?.failed) }]));
    return `${JSON.stringify({ workspace: true, truncated: true, repos: summaries })}\n`;
}

async function workspaceHealth(root, dirOverride, args, _seenSpans, deps) {
    const children = await resolveWorkspaceChildren(root, dirOverride);
    if (children.length === 0) return { text: deps.NO_GRAPH, isError: true };
    const fmt = args.format === "json" ? "json" : args.format === "sarif" ? "sarif" : "text";
    const { dir: _ignoredDir, ...childArgs } = args ?? {};
    const repos = {}, sarifRuns = [], chunks = [];
    let anyFailed = false;
    for (const child of children) {
        const childPath = typeof child === "string" ? child : child.path;
        const childName = typeof child === "string" ? child : (child.name ?? child.path);
        const res = await runSingleHealthTool(join(root, childPath), childArgs, undefined, { noGraphMessage: deps.NO_GRAPH, onMutate: deps.invalidateFreshness });
        if (res.isError && res.text === deps.NO_GRAPH) continue;
        if (res.isError && !res.thresholdFailed) return res;
        if (res.thresholdFailed) anyFailed = true;
        if (fmt === "json") repos[childName] = JSON.parse(res.text);
        else if (fmt === "sarif") for (const run of JSON.parse(res.text)?.runs ?? []) sarifRuns.push({ ...run, properties: { ...(run?.properties ?? {}), repo: childName } });
        else chunks.push(`=== ${childName} ===\n${res.text.trimEnd()}`);
    }
    if (fmt === "json") return Object.keys(repos).length ? { text: capWorkspaceHealthJson(repos), isError: anyFailed } : { text: deps.NO_GRAPH, isError: true };
    if (fmt === "sarif") return sarifRuns.length ? { text: capHealthSarif(`${JSON.stringify({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0", runs: sarifRuns }, null, 2)}\n`), isError: anyFailed } : { text: deps.NO_GRAPH, isError: true };
    return chunks.length ? { text: capMcpBytes(`${chunks.join("\n\n")}\n`), isError: anyFailed } : { text: deps.NO_GRAPH, isError: true };
}

function stripWorkspaceSpanSuffix(spec) {
    const ci = spec.lastIndexOf(":");
    return (ci <= 0 || (ci === 1 && /^[A-Za-z]:[\\/]/.test(spec))) ? spec : spec.slice(0, ci);
}

function invalidateWorkspaceEditSpans(seenSpans, prefix, args) {
    if (!seenSpans) return;
    for (const k of ["target", "from", "to"]) {
        if (typeof args[k] !== "string" || !args[k].trim()) continue;
        const p = stripWorkspaceSpanSuffix(args[k].trim());
        invalidateEditedSpans(seenSpans, p.startsWith(prefix) ? p : `${prefix}${p}`, 1);
    }
    if (args.action === "rename") {
        for (const key of Object.keys(seenSpans)) if (key.startsWith(prefix)) delete seenSpans[key];
    }
}

async function workspaceEdit(root, dirOverride, args, seenSpans, deps) {
    const ws = readWorkspaceMeta(root, dirOverride);
    const childPath = resolveMatchedChildPath(ws, String(args.target ?? args.from ?? args.in ?? ""));
    if (!childPath) return { text: "plexer_edit in a workspace requires `target`, `from`, or `in` prefixed with a child repo path, or explicit `dir`", isError: true };
    const prefix = `${childPath}/`, childArgs = { ...args };
    if (args.action === "move" && typeof args.to === "string" && args.to.trim()) {
        const toChild = resolveMatchedChildPath(ws, args.to.trim());
        if (toChild && toChild !== childPath) {
            return { text: `plexer_edit move cannot move across workspace repos ("${childPath}" -> "${toChild}")`, isError: true };
        }
    }
    for (const k of ["target", "from", "to", "in"]) {
        if (typeof childArgs[k] === "string" && childArgs[k].startsWith(prefix)) childArgs[k] = childArgs[k].slice(prefix.length) || (k === "in" ? undefined : "");
    }
    const res = await deps.callSingleTool(join(root, childPath), "plexer_edit", childArgs, undefined, seenSpans);
    if (!res.isError && args.dry_run !== true) {
        deps.invalidateFreshness?.(root);
        invalidateWorkspaceEditSpans(seenSpans, prefix, args);
    }
    return res;
}

async function workspaceTrace(root, dirOverride, args, _seenSpans, deps) {
    const target = String(args.target ?? args.symbol ?? "").trim();
    if (!target) return { text: "plexer_trace requires `target`", isError: true };
    const wg = (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride);
    if (wg.loaded.length === 0) return { text: deps.NO_GRAPH, isError: true };
    const { traceExecutionFlow, formatTraceText } = await import("../graph/trace.js");
    const direction = args.up === true ? "up" : (args.down === true ? "down" : String(args.direction || "both"));
    const traceOpts = { direction, depth: args.depth, maxPaths: args.max_paths ?? args.maxPaths ?? args.limit };
    const matchedChild = resolveMatchedChildPath(readWorkspaceMeta(root, dirOverride), target);
    const candidates = matchedChild
        ? wg.loaded.filter((l) => l.child === matchedChild)
        : wg.loaded;
    const chunks = [];
    let lastErr = null;
    for (const { child, graph } of candidates) {
        const innerTarget = matchedChild && target.startsWith(`${child}/`) ? target.slice(child.length + 1) : target;
        const res = traceExecutionFlow(graph, innerTarget, traceOpts);
        if (res.ok) chunks.push(`## ${child}/\n${formatTraceText(res).trimEnd()}`);
        else lastErr = res;
    }
    if (chunks.length > 0) return { text: deps.capMcpText(`${chunks.join("\n\n")}\n`), isError: false };
    return { text: lastErr ? formatTraceText(lastErr) : `symbol "${target}" not found in workspace`, isError: true };
}

const WORKSPACE_TOOL_HANDLERS = {
    plexer_find_code: async (root, dirOverride, args, seenSpans, deps) => {
        const { federateAsk } = await getWorkspaceMod();
        return deps.runAskBatch(root, args, seenSpans, (q, opts) => federateAsk(root, dirOverride, q, opts));
    },
    plexer_read: workspaceRead,
    plexer_file_api: workspaceFileApi,
    plexer_trace_calls: workspaceTraceCalls,
    plexer_trace: workspaceTrace,
    plexer_find_all: async (root, dirOverride, args, seenSpans, deps) => {
        const { federateGrep } = await getWorkspaceMod();
        return deps.runGrepBatch(root, args, seenSpans, (pat, opts) => federateGrep(root, dirOverride, pat, opts));
    },
    plexer_repo_map: async (root, dirOverride, args, _s, deps) => {
        const [{ federateMap }, { analyzeGitHistory }] = await Promise.all([getWorkspaceMod(), deps.importMod("history")]);
        return { text: federateMap(root, dirOverride, { maxDirs: deps.parseMaxDirs(args), churn: args.churn === true, analyzeGitHistory }), isError: false };
    },
    plexer_blast: async (root, dirOverride, args, _s, deps) => {
        const wg = (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride);
        if (wg.loaded.length === 0) return { text: deps.NO_GRAPH, isError: true };
        const chunks = [];
        for (const { child } of wg.loaded) {
            const res = await deps.runBlastOnRepo(join(root, child), undefined, args);
            if (!res.isError) chunks.push(`## ${child}/\n${res.text.trimEnd()}`);
        }
        return chunks.length ? { text: deps.capMcpText(`${chunks.join("\n\n")}\n`), isError: false } : { text: "could not read a diff in any workspace repository", isError: true };
    },
    plexer_health: workspaceHealth,
    plexer_check_freshness: async (root, dirOverride) => ({ text: (await (await getWorkspaceMod()).federateCheck(root, dirOverride)).text, isError: false }),
    plexer_dossier: async (root, dirOverride, _args, _s, deps) => {
        const children = await resolveWorkspaceChildren(root, dirOverride);
        if (children.length === 0) return { text: deps.NO_GRAPH, isError: true };
        const { getOrBuildRepoDossier, formatRepoDossier } = await import("../context/dossier.js");
        const chunks = [];
        for (const child of children) {
            const p = typeof child === "string" ? child : child.path, name = typeof child === "string" ? child : (child.name ?? child.path);
            const rendered = formatRepoDossier(getOrBuildRepoDossier(join(root, p))).trimEnd();
            if (rendered) chunks.push(`## ${name}/\n${rendered}`);
        }
        return chunks.length ? { text: deps.capMcpText(`${chunks.join("\n\n")}\n`), isError: false } : { text: deps.NO_GRAPH, isError: true };
    },
    plexer_batch: (root, dirOverride, args, seenSpans, deps) => deps.runBatchOps(args, {
        opMap: WORKSPACE_BATCH_OP_TO_TOOL, unsupportedText: "unsupported workspace batch op",
        dispatch: (_op, mapped, subArgs) => callWorkspaceTool(root, dirOverride, mapped, subArgs, seenSpans, deps),
    }),
    plexer_edit: workspaceEdit,
};

export async function callWorkspaceTool(root, dirOverride, name, args, seenSpans = null, deps = {}) {
    const handler = WORKSPACE_TOOL_HANDLERS[name];
    return handler ? handler(root, dirOverride, args, seenSpans, deps) : null;
}
