/** The MCP tools for a workspace of several repositories. */
import { isAbsolute, join, posix } from "node:path";
import { readWorkspaceMeta } from "../context/workspace-path.js";
import { invalidateEditedSpans } from "../util/spans.js";
import { capHealthSarif, capMcpBytes, MCP_HEALTH_MAX_BYTES, runSingleHealthTool } from "./health-tool.js";

const childCtxDir = (dirOverride) => (dirOverride && isAbsolute(dirOverride) ? undefined : dirOverride);

let workspaceModPromise;
const getWorkspaceMod = () => (workspaceModPromise ??= import("../workspace/workspace.js"));

export const WORKSPACE_BATCH_OP_TO_TOOL = {
    explore: "plexer_explore",
    read: "plexer_read",
    view: "plexer_read",
    callers: "plexer_trace_calls",
    callees: "plexer_trace_calls",
    grep: "plexer_find_all",
    map: "plexer_repo_map",
    blast: "plexer_blast",
    diff: "plexer_diff",
    diag: "plexer_diag",
    test: "plexer_test",
    exec: "plexer_exec",
    health: "plexer_health",
    freshness: "plexer_check_freshness",
};

function resolveMatchedChildPath(ws, rawTarget) {
    const childPaths = (ws?.children ?? [])
        .map((c) => (typeof c === "string" ? c : c?.path))
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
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
        for (const n of graph.nodes)
            if (n.path && !seen.has(n.path)) {
                seen.add(n.path);
                paths.push(`${child}/${n.path}`);
            }
    }
    return paths.sort();
}

async function tryWorkspaceFoldRead(root, dirOverride, specs, args, seenSpans, deps) {
    if (args.fold !== true) return null;
    const ws = readWorkspaceMeta(root, dirOverride),
        groups = new Map(),
        matchedChildren = new Set();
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
        return deps.singleRead(
            join(root, only.childPath),
            { ...args, spans: only.innerSpecs },
            undefined,
            seenSpans,
            only.childPath,
        );
    }
    const multiChild = matchedChildren.size > 1,
        chunks = [],
        deliveries = [];
    let okCount = 0;
    for (const { childPath, innerSpecs } of groups.values()) {
        const res = await deps.singleRead(
            join(root, childPath),
            { ...args, spans: innerSpecs },
            undefined,
            seenSpans,
            childPath,
        );
        if (res.onDelivered) deliveries.push(res.onDelivered);
        if (!res.isError) okCount++;
        const text = String(res.text ?? "").trimEnd();
        chunks.push(multiChild ? `## ${childPath}/\n${text}` : text);
    }
    return deps.cappedResult(`${chunks.join("\n\n")}\n`, args.full === true ? 24000 : 12000, okCount === 0, () => {
        for (const deliver of deliveries) deliver();
    });
}

async function workspaceRead(root, dirOverride, args, seenSpans, deps) {
    const specs = deps.parseCommaOrArrayList(args.spans ?? args.file);
    if (specs.length === 0) return { text: "plexer_read requires spans", isError: true };
    if (args.skeleton === true) return workspaceSkeleton(root, dirOverride, deps.filesOf(args), deps);
    const folded = await tryWorkspaceFoldRead(root, dirOverride, specs, args, seenSpans, deps);
    if (folded) return folded;
    const [{ federateRead }, { formatReadSpans }, { suggestClosestFiles }] = await Promise.all([
        getWorkspaceMod(),
        deps.importMod("readSpans"),
        deps.importMod("textHelpers"),
    ]);
    const isFull = args.full === true,
        snapshots = [];
    const r = federateRead(root, dirOverride, specs, {
        pendingSnapshots: snapshots,
        full: isFull,
        callers: args.include_callers === true,
        ...(seenSpans?._readSnapshots
            ? { readSnapshots: seenSpans._readSnapshots, sessionTurn: seenSpans._readTurnState?.turn ?? 0 }
            : {}),
    });
    if (r.blocks.some((b) => b.error && !b.error.includes("did you mean:"))) {
        const wsPaths = await collectWorkspacePaths(root, dirOverride);
        for (const b of r.blocks) {
            if (!b.error || b.error.includes("did you mean:") || b.error.includes("sensitive")) continue;
            const hints = suggestClosestFiles(String(b.spec ?? "").split(":")[0], wsPaths, 3);
            if (hints.length) b.error = `${b.error} — did you mean: ${hints.join(", ")}?`;
        }
    }
    return deps.finishRead(r, formatReadSpans, seenSpans, isFull, root, snapshots);
}

async function workspaceSkeleton(root, dirOverride, files, deps) {
    const [{ federateSkeleton }, { formatSkeleton }, { suggestClosestFiles }] = await Promise.all([
        getWorkspaceMod(),
        deps.importMod("skeleton"),
        deps.importMod("textHelpers"),
    ]);
    const results = files.map((f) => federateSkeleton(root, dirOverride, f));
    const needsHints = (r) =>
        !r.entries?.length && r.note && !r.note.includes("ambiguous") && !r.note.includes("did you mean:");
    if (results.some(needsHints)) {
        const wsPaths = await collectWorkspacePaths(root, dirOverride);
        for (const r of results)
            if (needsHints(r)) {
                const hints = suggestClosestFiles(r.file, wsPaths, 3);
                if (hints.length) r.note = `${r.note} — did you mean: ${hints.join(", ")}?`;
            }
    }
    const text =
        results.length === 1
            ? formatSkeleton(results[0])
            : `${results.map((r) => formatSkeleton(r).trimEnd()).join("\n\n")}\n`;
    return {
        text: deps.capMcpText(text),
        isError: results.every((r) => !r.entries?.length && Boolean(r.note || r.error)),
    };
}

async function workspaceTraceCalls(root, dirOverride, args, seenSpans, deps) {
    const { queries, find, show, error } = deps.callersRequest(args, seenSpans);
    if (error) return { text: error, isError: true };
    const { text, found, blocks } = (await getWorkspaceMod()).federateCallers(root, dirOverride, queries, {
        ...find,
        ...show,
    });
    return deps.cappedResult(text, undefined, !found, () => {
        for (const block of blocks) deps.markShownSource(seenSpans, block.text, root, `${block.repo}/`);
    });
}

function capWorkspaceHealthJson(repos, maxBytes = MCP_HEALTH_MAX_BYTES) {
    for (const indent of [2, 0]) {
        const s = `${JSON.stringify({ workspace: true, repos }, null, indent || undefined)}\n`;
        if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
    }
    const names = Object.keys(repos);
    const totalAll = names.reduce(
        (acc, n) => acc + (Array.isArray(repos[n]?.findings) ? repos[n].findings.length : 0),
        0,
    );
    const renderWithBudget = (limitTotal) => {
        const out = {};
        let rem = limitTotal;
        for (const n of names) {
            const e = repos[n];
            if (e && typeof e === "object" && Array.isArray(e.findings)) {
                const take = Math.min(e.findings.length, rem);
                rem -= take;
                const total = e.totalFindings ?? e.findings.length;
                out[n] = {
                    ...e,
                    findings: e.findings.slice(0, take),
                    truncated: true,
                    totalFindings: total,
                    omittedFindings: Math.max(0, total - take),
                };
            } else {
                out[n] = e;
            }
        }
        return `${JSON.stringify({ workspace: true, truncated: true, repos: out })}\n`;
    };
    const zeroRender = renderWithBudget(0);
    if (Buffer.byteLength(zeroRender, "utf8") <= maxBytes) {
        let lo = 0,
            hi = totalAll,
            best = zeroRender;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const cand = renderWithBudget(mid);
            if (Buffer.byteLength(cand, "utf8") <= maxBytes) {
                best = cand;
                lo = mid + 1;
            } else hi = mid - 1;
        }
        return best;
    }
    const summaries = Object.fromEntries(
        names.map((n) => [
            n,
            {
                mode: repos[n]?.mode ?? "health",
                score: repos[n]?.score?.objective ?? null,
                activeCount: repos[n]?.score?.activeCount ?? null,
                failed: Boolean(repos[n]?.failCheck?.failed),
            },
        ]),
    );
    return `${JSON.stringify({ workspace: true, truncated: true, repos: summaries })}\n`;
}

async function workspaceHealth(root, dirOverride, args, _seenSpans, deps) {
    const children = await resolveWorkspaceChildren(root, dirOverride);
    if (children.length === 0) return { text: deps.NO_GRAPH, isError: true };
    const fmt = args.format === "json" ? "json" : args.format === "sarif" ? "sarif" : "text";
    const { dir: _ignoredDir, ...childArgs } = args ?? {};
    const repos = {},
        sarifRuns = [],
        chunks = [];
    let anyFailed = false;
    for (const child of children) {
        const childPath = typeof child === "string" ? child : child.path;
        const childName = typeof child === "string" ? child : (child.name ?? child.path);
        const res = await runSingleHealthTool(join(root, childPath), childArgs, childCtxDir(dirOverride), {
            noGraphMessage: deps.NO_GRAPH,
            onMutate: deps.invalidateFreshness,
        });
        if (res.isError && res.text === deps.NO_GRAPH) continue;
        if (res.isError && !res.thresholdFailed) return res;
        if (res.thresholdFailed) anyFailed = true;
        if (fmt === "json") repos[childName] = JSON.parse(res.text);
        else if (fmt === "sarif")
            for (const run of JSON.parse(res.text)?.runs ?? [])
                sarifRuns.push({ ...run, properties: { ...(run?.properties ?? {}), repo: childName } });
        else chunks.push(`=== ${childName} ===\n${res.text.trimEnd()}`);
    }
    if (fmt === "json")
        return Object.keys(repos).length
            ? { text: capWorkspaceHealthJson(repos), isError: anyFailed }
            : { text: deps.NO_GRAPH, isError: true };
    if (fmt === "sarif")
        return sarifRuns.length
            ? {
                  text: capHealthSarif(
                      `${JSON.stringify({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0", runs: sarifRuns }, null, 2)}\n`,
                  ),
                  isError: anyFailed,
              }
            : { text: deps.NO_GRAPH, isError: true };
    return chunks.length
        ? { text: capMcpBytes(`${chunks.join("\n\n")}\n`), isError: anyFailed }
        : { text: deps.NO_GRAPH, isError: true };
}

function stripWorkspaceSpanSuffix(spec) {
    const ci = spec.lastIndexOf(":");
    return ci <= 0 || (ci === 1 && /^[A-Za-z]:[\\/]/.test(spec)) ? spec : spec.slice(0, ci);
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
    if (!childPath)
        return {
            text: "plexer_edit in a workspace requires `target`, `from`, or `in` prefixed with a child repo path, or explicit `dir`",
            isError: true,
        };
    const prefix = `${childPath}/`,
        childArgs = { ...args };
    if (args.action === "move" && typeof args.to === "string" && args.to.trim()) {
        const normTo = posix.normalize(args.to.trim().replace(/\\/g, "/"));
        if (normTo === ".." || normTo.startsWith("../") || normTo.startsWith("/")) {
            return { text: `plexer_edit move destination escapes workspace repo: "${args.to}"`, isError: true };
        }
        const toChild = resolveMatchedChildPath(ws, normTo);
        if (toChild && toChild !== childPath) {
            return {
                text: `plexer_edit move cannot move across workspace repos ("${childPath}" -> "${toChild}")`,
                isError: true,
            };
        }
        if (args.to.trim().replace(/\\/g, "/").startsWith(prefix) && !normTo.startsWith(prefix)) {
            return { text: `plexer_edit move escapes workspace repo "${childPath}" via "${args.to}"`, isError: true };
        }
    }
    for (const k of ["target", "from", "to", "in"]) {
        if (typeof childArgs[k] === "string" && childArgs[k].startsWith(prefix))
            childArgs[k] = childArgs[k].slice(prefix.length) || (k === "in" ? undefined : "");
    }
    const res = await deps.callSingleTool(
        join(root, childPath),
        "plexer_edit",
        childArgs,
        childCtxDir(dirOverride),
        seenSpans,
    );
    if (!res.isError && args.dry_run !== true && args.dryRun !== true) {
        deps.invalidateFreshness?.(root);
        invalidateWorkspaceEditSpans(seenSpans, prefix, args);
    }
    return res;
}

const WORKSPACE_TOOL_HANDLERS = {
    plexer_explore: async (root, dirOverride, args, _seenSpans, deps) => {
        const result = (await getWorkspaceMod()).federateExplore(root, dirOverride, args.query, {
            in: deps.optIn(args),
        });
        return { text: deps.capMcpText(result.text), isError: false };
    },
    plexer_read: workspaceRead,
    plexer_trace_calls: workspaceTraceCalls,
    plexer_find_all: async (root, dirOverride, args, seenSpans, deps) => {
        const { federateGrep } = await getWorkspaceMod();
        return deps.runGrepBatch(root, args, seenSpans, (pat, opts) => federateGrep(root, dirOverride, pat, opts));
    },
    plexer_repo_map: async (root, dirOverride, args, _s, deps) => {
        const [{ federateMap }, { analyzeGitHistory }] = await Promise.all([
            getWorkspaceMod(),
            deps.importMod("history"),
        ]);
        return {
            text: federateMap(root, dirOverride, {
                maxDirs: deps.parseMaxDirs(args),
                churn: args.churn === true,
                analyzeGitHistory,
            }),
            isError: false,
        };
    },
    plexer_blast: async (root, dirOverride, args, _s, deps) => {
        const wg = (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride);
        if (wg.loaded.length === 0) return { text: deps.NO_GRAPH, isError: true };
        const chunks = [];
        for (const { child } of wg.loaded) {
            const res = await deps.runBlastOnRepo(join(root, child), childCtxDir(dirOverride), args);
            if (!res.isError) chunks.push(`## ${child}/\n${res.text.trimEnd()}`);
        }
        return chunks.length
            ? { text: deps.capMcpText(`${chunks.join("\n\n")}\n`), isError: false }
            : { text: "could not read a diff in any workspace repository", isError: true };
    },
    plexer_diff: async (root, dirOverride, args, _s, deps) => {
        const wg = (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride);
        if (wg.loaded.length === 0) return { text: deps.NO_GRAPH, isError: true };
        const chunks = [];
        let anyError = false;
        for (const { child } of wg.loaded) {
            const res = await deps.callSingleTool(join(root, child), "plexer_diff", args, childCtxDir(dirOverride));
            if (res.isError) anyError = true;
            chunks.push(`## ${child}/\n${res.text.trimEnd()}`);
        }
        return { text: deps.capMcpText(`${chunks.join("\n\n")}\n`), isError: anyError };
    },
    plexer_diag: async (root, dirOverride, args, _s, deps) => {
        const wg = (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride);
        if (wg.loaded.length === 0) return { text: deps.NO_GRAPH, isError: true };
        const chunks = [];
        let anyError = false;
        for (const { child } of wg.loaded) {
            const res = await deps.callSingleTool(join(root, child), "plexer_diag", args, childCtxDir(dirOverride));
            if (res.isError) anyError = true;
            chunks.push(`## ${child}/\n${res.text.trimEnd()}`);
        }
        return { text: deps.capMcpText(`${chunks.join("\n\n")}\n`), isError: anyError };
    },
    plexer_test: async (root, dirOverride, args, _s, deps) => {
        const wg = (await getWorkspaceMod()).loadWorkspaceGraphs(root, dirOverride);
        if (wg.loaded.length === 0) return { text: deps.NO_GRAPH, isError: true };
        const chunks = [];
        let anyError = false;
        for (const { child } of wg.loaded) {
            const res = await deps.callSingleTool(join(root, child), "plexer_test", args, childCtxDir(dirOverride));
            if (res.isError) anyError = true;
            chunks.push(`## ${child}/\n${res.text.trimEnd()}`);
        }
        return { text: deps.capMcpText(`${chunks.join("\n\n")}\n`), isError: anyError };
    },
    plexer_exec: (root, _dirOverride, args, _s, deps) => deps.callSingleTool(root, "plexer_exec", args, undefined),
    plexer_health: workspaceHealth,
    plexer_check_freshness: async (root, dirOverride) => ({
        text: (await (await getWorkspaceMod()).federateCheck(root, dirOverride)).text,
        isError: false,
    }),
    plexer_batch: (root, dirOverride, args, seenSpans, deps) =>
        deps.runBatchOps(args, {
            opMap: WORKSPACE_BATCH_OP_TO_TOOL,
            unsupportedText: "unsupported workspace batch op",
            dispatch: (_op, mapped, subArgs) => callWorkspaceTool(root, dirOverride, mapped, subArgs, seenSpans, deps),
        }),
    plexer_edit: workspaceEdit,
};

export async function callWorkspaceTool(root, dirOverride, name, args, seenSpans = null, deps = {}) {
    const handler =
        typeof name === "string" && Object.hasOwn(WORKSPACE_TOOL_HANDLERS, name) ? WORKSPACE_TOOL_HANDLERS[name] : null;
    return handler ? handler(root, dirOverride, args, seenSpans, deps) : null;
}
