import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contextDirFor, normalizePathPrefix } from "../../util/paths.js";
import { assertCacheTarget } from "../../util/cache-target.js";
import { nearestPlexerRoot } from "../../graph/root.js";
import { loadSessionStoreHelpers, parseNonNegIntOption, resolveQueryRootDir } from "./context.js";
import {
    AGY_BATCH_MAX_BYTES,
    extractSurvivingReadSpans,
    getBatchContext,
    isMutatingBatchSub,
    runWithBatchContext,
} from "../batch.js";
import { mergeSpan, plural, stampSeenMtime } from "../../util/spans.js";

const VIZ_TABS = ["context", "code", "files", "symbols", "outline", "treemap"];
const KNOWN_AGENT_LIST =
    "codex (agents), adal, cursor, gemini, grok, hermes, antigravity, copilot, kiro, windsurf, claude, opencode";
const AGENT_ID_ALIASES = {
    codex: "agents",
    "openai-codex": "agents",
    agy: "antigravity",
    "claude-code": "claude",
    claude_code: "claude",
};
const CLI_BIN_PATH = fileURLToPath(new URL("../../../bin/plexer.js", import.meta.url));
const VIEWER_DIR = fileURLToPath(new URL("../../viewer/", import.meta.url));

function parseAndNormalizeAgentIds(rawAgents, validIds) {
    if (!Array.isArray(rawAgents) || rawAgents.length === 0) return { ids: null, unknown: [] };
    const allowed = validIds ? new Set(validIds) : null,
        ids = [],
        unknown = [];
    for (const tok of rawAgents
        .flatMap((x) => String(x ?? "").split(/[\s,]+/))
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)) {
        const canonical = AGENT_ID_ALIASES[tok] || tok;
        if (allowed && !allowed.has(canonical)) {
            if (!unknown.includes(tok)) unknown.push(tok);
        } else if (!ids.includes(canonical)) ids.push(canonical);
    }
    return { ids, unknown };
}

async function warnUnsupportedExtensions(exts, ctx) {
    if (!exts?.length) return;
    const { unsupportedExtensions, supportedExtensions } = await import("../../graph/source-files.js");
    const bad = unsupportedExtensions(exts);
    if (bad.length === 0) return;
    for (const e of bad)
        ctx.errLine(
            `⚠ -e "${e.trim().startsWith(".") ? e.trim() : `.${e.trim()}`}": no parser registered for this extension — ignoring it.`,
        );
    ctx.errLine(`  supported: ${supportedExtensions().join(" ")}`);
}

function parseBuildConfigOptions(opts, ctx) {
    const buildConfigPatch = {};
    if (opts.includeDir?.length) {
        buildConfigPatch.includeDirs = [];
        for (const rawName of opts.includeDir) {
            const norm = normalizePathPrefix(rawName);
            if (
                !norm ||
                norm === "." ||
                isAbsolute(rawName) ||
                rawName.startsWith("/") ||
                norm.split("/").some((seg) => seg === ".." || seg.startsWith("."))
            ) {
                ctx.errLine(
                    rawName.startsWith(".")
                        ? `✗ --include-dir "${rawName}": dot-directories are never overridable`
                        : `✗ --include-dir "${rawName}": expected a clean repo-relative directory name or prefix`,
                );
                ctx.exit(1);
                return null;
            }
            buildConfigPatch.includeDirs.push(norm);
        }
    }
    let onlyDirs;
    if (opts.onlyDir?.length) {
        onlyDirs = opts.onlyDir.map((p) => normalizePathPrefix(p)).filter(Boolean);
        if (onlyDirs.length === 0) {
            ctx.errLine("✗ --only-dir: expected a non-empty repo-relative path");
            ctx.exit(1);
            return null;
        }
    }
    const followSubmodulesWasExplicit = ctx.explicitOpts.has("followSubmodules");
    const followNestedReposWasExplicit = ctx.explicitOpts.has("followNestedRepos");
    if (followSubmodulesWasExplicit && typeof opts.followSubmodules === "boolean")
        buildConfigPatch.followSubmodules = opts.followSubmodules;
    if (followNestedReposWasExplicit && typeof opts.followNestedRepos === "boolean")
        buildConfigPatch.followNestedRepos = opts.followNestedRepos;
    return { buildConfigPatch, onlyDirs, followSubmodulesWasExplicit, followNestedReposWasExplicit };
}

export async function executeGcCommand(ctx, dir, opts = {}) {
    const repoRoot = resolve(ctx.cwd, dir || ".");
    const dryRun = Boolean(opts.dryRun);
    const [{ pruneOrphanedWorktrees }, { pruneAstCas }, { pruneHealthCas }] = await Promise.all([
        import("../../storage/sqlite-store.js"),
        import("../../graph/ast-cas.js"),
        import("../../health/health-cas.js"),
    ]);
    const worktrees =
        opts.worktrees === false
            ? {
                  mainRoot: repoRoot,
                  dryRun,
                  prunedWorktrees: [],
                  compactedLive: [],
                  removedWiring: [],
                  skipped: [],
                  reclaimedBytes: 0,
              }
            : pruneOrphanedWorktrees(repoRoot, { dryRun, compactLive: true, pruneWiring: true });
    const cas =
        opts.cas === false || dryRun
            ? null
            : {
                  astCas: pruneAstCas(),
                  healthCas: pruneHealthCas(),
              };
    const casReclaimed = (cas?.astCas?.reclaimedBytes ?? 0) + (cas?.healthCas?.reclaimedBytes ?? 0);
    const totalReclaimedBytes = worktrees.reclaimedBytes + casReclaimed;
    const summary = { dryRun, mainRoot: worktrees.mainRoot, worktrees, cas, totalReclaimedBytes };
    if (opts.json) return ctx.outLine(JSON.stringify(summary, null, 2));
    const fmtMb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
    const prefix = dryRun ? "gc (dry-run)" : "gc";
    ctx.outLine(
        `✓ ${prefix}: reclaimed ${fmtMb(totalReclaimedBytes)} (${worktrees.prunedWorktrees.length} orphaned worktrees, ${worktrees.compactedLive.length} WALs checkpointed, ${worktrees.removedWiring.length} stale wiring.json)`,
    );
    if (cas) {
        const astP = cas.astCas?.pruned ?? 0;
        const hP = cas.healthCas?.pruned ?? 0;
        if (astP > 0 || hP > 0) ctx.outLine(`  cas: pruned ${astP} ast-cas and ${hP} health-cas entries`);
    }
}

export async function executeBuildCommand(ctx, dir, opts) {
    if (ctx.invokedName === "gc") return executeGcCommand(ctx, dir, opts);
    await warnUnsupportedExtensions(opts.extensions, ctx);
    const parsedCfg = parseBuildConfigOptions(opts, ctx);
    if (!parsedCfg) return;
    const { buildConfigPatch, onlyDirs, followSubmodulesWasExplicit, followNestedReposWasExplicit } = parsedCfg;
    const prevNoGitignore = process.env.PLEXER_NO_GITIGNORE;
    const prevNoIgnore = process.env.PLEXER_NO_IGNORE;
    const noGitignore = opts.gitignore === false || Boolean(prevNoGitignore);
    if (opts.gitignore === false) process.env.PLEXER_NO_GITIGNORE = "1";
    if (opts.ignore === false) process.env.PLEXER_NO_IGNORE = "1";
    try {
        const buildRoot = resolve(ctx.cwd, dir || "."),
            buildGlobalDir = ctx.getGlobalDir();
        if (Object.keys(buildConfigPatch).length > 0) {
            assertCacheTarget(buildRoot, contextDirFor(buildRoot, buildGlobalDir));
            (await import("../../util/state.js")).patchBuildConfig(buildRoot, buildConfigPatch, buildGlobalDir);
        }
        if ((await import("../../workspace/workspace.js")).isWorkspaceBuildRoot(buildRoot, buildGlobalDir)) {
            const { runWorkspaceBuild } = await import("../../workspace/workspace-cli.js");
            return await ctx.runExternal(() =>
                runWorkspaceBuild(buildRoot, {
                    extensions: opts.extensions,
                    reuse: opts.reuse,
                    exportWiring: Boolean(opts.exportWiring),
                    childConfig: ctx.cliConfig(),
                    override: buildGlobalDir,
                    includeDirs: opts.includeDir,
                    followSubmodules: followSubmodulesWasExplicit ? opts.followSubmodules : undefined,
                    followNestedRepos: followNestedReposWasExplicit ? opts.followNestedRepos : undefined,
                }),
            );
        }
        const { buildGraph } = await import("../../graph/build.js");
        const g = await buildGraph(buildRoot, {
            contextDir: buildGlobalDir,
            extensions: opts.extensions,
            reuse: opts.reuse,
            onlyDirs,
            cards: Boolean(opts.cards),
            exportWiring: Boolean(opts.exportWiring),
        });
        const fmt = (o) =>
            Object.entries(o)
                .sort((a, b) => b[1] - a[1])
                .map(([k, n]) => `${n} ${k}`)
                .join(", ");
        ctx.outLine(
            `✓ wiring: ${g.nodes} nodes (${fmt(g.byKind)}), ${g.edges} edges${g.cards ? `, ${plural(g.cards, "card")}` : ""} [${g.languages.join(", ")}]`,
        );
        ctx.outLine(`  parsed: ${g.parsed} of ${g.files} files (${g.reused} replayed from cache)`);
        if (g.seededFrom) ctx.outLine(`  seeded: copied a starting graph from ${g.seededFrom} (git worktree)`);
        ctx.outLine(`  → ${g.contextDir}`);
        for (const e of g.errors) ctx.errLine(`✗ ${e}`);
        const rel = relative(ctx.cwd, g.contextDir) || "plexer";
        ctx.outLine(
            noGitignore
                ? `  ${rel}/ is a local cache — add it to your gitignore if you want it untracked.`
                : `  ${rel}/ is git-ignored (added automatically) — a local cache; teammates run \`plexer build\` to get their own.`,
        );
    } finally {
        if (opts.gitignore === false) {
            if (prevNoGitignore === undefined) delete process.env.PLEXER_NO_GITIGNORE;
            else process.env.PLEXER_NO_GITIGNORE = prevNoGitignore;
        }
        if (opts.ignore === false) {
            if (prevNoIgnore === undefined) delete process.env.PLEXER_NO_IGNORE;
            else process.env.PLEXER_NO_IGNORE = prevNoIgnore;
        }
    }
}

export async function executeCheckCommand(ctx, dirArg, opts) {
    await warnUnsupportedExtensions(opts.extensions, ctx);
    const dir = ctx.queryRoot(dirArg),
        checkGlobalDir = ctx.getGlobalDir();
    if ((await import("../../context/workspace-path.js")).readWorkspaceMeta(dir, checkGlobalDir)) {
        const { runWorkspaceCheck } = await import("../../workspace/workspace-cli.js");
        return ctx.runExternal(() =>
            runWorkspaceCheck(dir, checkGlobalDir, {
                json: opts.json,
                extensions: opts.extensions,
                strict: Boolean(opts.strict),
            }),
        );
    }
    const { checkGraph, formatGraphCheckReport } = await import("../../graph/check.js");
    const g = await checkGraph(dir, {
        extensions: opts.extensions,
        contextDir: checkGlobalDir,
        strict: Boolean(opts.strict),
        probeDrift: ctx.io.probeDrift,
    });
    ctx.outLine(
        opts.json
            ? JSON.stringify({ graph: g.missing ? null : g }, null, 2)
            : g.missing
              ? "plexer check: NO GRAPH\n\nNo plexer/ graph found. Run `plexer build` first."
              : formatGraphCheckReport(g),
    );
    if (g.missing || !g.ok) ctx.exit(1);
}

class BatchExitSignal extends Error {
    constructor(code = 0) {
        super(`batch subcommand exit ${code}`);
        this.code = code;
    }
}

function cloneSessionSnapshot(state) {
    if (!state || typeof state !== "object") return undefined;
    const seenSpans = {};
    if (state.seenSpans && typeof state.seenSpans === "object") {
        for (const [k, ivs] of Object.entries(state.seenSpans)) {
            if (Array.isArray(ivs)) seenSpans[k] = ivs.map((p) => (Array.isArray(p) ? [...p] : p));
        }
    }
    return {
        ...state,
        seenSpans,
        readSnapshots: state.readSnapshots && typeof state.readSnapshots === "object" ? { ...state.readSnapshots } : {},
        seenMtimes: state.seenMtimes && typeof state.seenMtimes === "object" ? { ...state.seenMtimes } : {},
        seenVersions: state.seenVersions && typeof state.seenVersions === "object" ? { ...state.seenVersions } : {},
        fileSliceCounts:
            state.fileSliceCounts && typeof state.fileSliceCounts === "object" ? { ...state.fileSliceCounts } : {},
        lastFileReadEnd:
            state.lastFileReadEnd && typeof state.lastFileReadEnd === "object" ? { ...state.lastFileReadEnd } : {},
    };
}

// Stage read history until pooling finishes; on truncation commit only the exact surviving spans.
function batchSessions(live, json, repoRoot = null, defaultSessionId = null) {
    const pending = new Map();
    const initialSnapshots = new Map();
    const touchedIds = new Set();
    let hadMutation = false;
    let truncatedPooled = null;
    const staged = {
        _deferDiskWrite: true,
        has: (id) => pending.has(id) || Boolean(live?.has?.(id)),
        get(id) {
            touchedIds.add(id);
            if (!pending.has(id)) {
                if (!live) return undefined;
                const state = live.get(id);
                if (!state) return undefined;
                const snap = cloneSessionSnapshot(state);
                if (!initialSnapshots.has(id)) initialSnapshots.set(id, cloneSessionSnapshot(state));
                pending.set(id, snap);
            }
            return pending.get(id);
        },
        set(id, state) {
            touchedIds.add(id);
            if (!initialSnapshots.has(id) && state) initialSnapshots.set(id, cloneSessionSnapshot(state));
            pending.set(id, state);
        },
    };
    return {
        cacheFor(mutating) {
            // Keep prior staged read history separate until commit/truncation; mutating ops run against live.
            if (mutating) hadMutation = true;
            return mutating || json ? live : staged;
        },
        onTruncate(pooledText = "") {
            truncatedPooled = String(pooledText ?? "");
            pending.clear();
        },
        async commit() {
            if (truncatedPooled !== null) {
                if (hadMutation) {
                    truncatedPooled = null;
                    return;
                }
                const surviving = extractSurvivingReadSpans(truncatedPooled);
                const files = Object.keys(surviving);
                if (!files.length) {
                    truncatedPooled = null;
                    return;
                }
                const targetIds = touchedIds.size > 0 ? [...touchedIds] : defaultSessionId ? [defaultSessionId] : [];
                if (!targetIds.length) {
                    truncatedPooled = null;
                    return;
                }
                const { readEngineSession, saveAgyContext } = await loadSessionStoreHelpers(repoRoot);
                const mtimeRoots = repoRoot ? [repoRoot] : [];
                for (const id of targetIds) {
                    const base = live?.has?.(id)
                        ? cloneSessionSnapshot(live.get(id))
                        : initialSnapshots.has(id)
                          ? cloneSessionSnapshot(initialSnapshots.get(id))
                          : cloneSessionSnapshot(readEngineSession(id));
                    if (!base) continue;
                    base.seenSpans = base.seenSpans && typeof base.seenSpans === "object" ? base.seenSpans : {};
                    for (const file of files) {
                        for (const [s, e] of surviving[file]) mergeSpan(base.seenSpans, file, s, e);
                        if (mtimeRoots.length) stampSeenMtime(base, file, mtimeRoots);
                    }
                    saveAgyContext(id, base, { sessionCache: live });
                }
                truncatedPooled = null;
                return;
            }
            if (!pending.size) return;
            const { saveAgyContext } = await loadSessionStoreHelpers(repoRoot);
            for (const [id, state] of pending) saveAgyContext(id, state, { sessionCache: live });
            pending.clear();
        },
    };
}

async function runBatchSubcommandCaptured(ctx, subArgv, extraIo = {}) {
    let stdout = "",
        stderr = "",
        exitCode = 0;
    const toStr = (chunk, enc) =>
        Buffer.isBuffer(chunk) ? chunk.toString(typeof enc === "string" ? enc : "utf8") : String(chunk ?? "");
    try {
        await ctx.runCliFn(["node", "plexer", ...subArgv], {
            isCaptured: true,
            inBatch: true,
            batchMaxBytes: extraIo.batchMaxBytes ?? null,
            cwd: ctx.cwd,
            sessionId: ctx.getSessionId(),
            sessionCache: extraIo.sessionCache,
            antigravityPipeCap: ctx.io.antigravityPipeCap,
            probeDrift: ctx.io.probeDrift,
            checkedGraphs: extraIo.checkedGraphs,
            lspPool: ctx.io.lspPool,
            workingCapsule: ctx.io.workingCapsule,
            cacheGet: ctx.io.cacheGet,
            cacheSet: ctx.io.cacheSet,
            skipIgnoredScan: Boolean(extraIo.skipIgnoredScan),
            skipPeelScopes: Boolean(extraIo.skipPeelScopes),
            writeOut: (c, e) => {
                stdout += toStr(c, e);
            },
            writeErr: (c, e) => {
                stderr += toStr(c, e);
            },
            exit: (code = 0) => {
                throw new BatchExitSignal(Number(code) || 0);
            },
        });
    } catch (err) {
        if (err instanceof BatchExitSignal) exitCode = err.code;
        else {
            exitCode = 1;
            stderr += `${err instanceof Error ? err.message : String(err)}\n`;
        }
    }
    return { stdout, stderr, exitCode };
}

const GREP_BOOL_SPECS = [
    ["fixed", "-F", "--fixed"],
    ["ignoreCase", "-i", "--ignore-case"],
    ["wordRegexp", "-w", "--word-regexp"],
    ["filesWithMatches", "-l", "--files-with-matches"],
    ["count", "-c", "--count"],
    ["full", "--full", "--raw"],
    ["extendedRegexp", "-E", "--extended-regexp"],
    ["lineNumber", "-n", "--line-number"],
];
const GREP_VAL_SPECS = [
    ["context", "-C", "--context"],
    ["beforeContext", "-B", "--before-context"],
    ["afterContext", "-A", "--after-context"],
    ["maxCount", "-m", "--max-count"],
    ["maxLines", "--max-lines"],
    ["maxBytes", "--max-bytes"],
    ["in", "--in", "--path"],
    ["ext", "--ext"],
    ["dir", "--dir"],
    ["session", "--session"],
];
const BATCH_GREP_BOOL_FLAGS = {
    "--source": ["source", true],
    "--no-source": ["source", false],
    "--no-refresh": ["noRefresh", true],
    "--refresh": ["forceRefresh", true],
};
const COMBINED_GREP_SHORT_FLAGS = {};
for (const [key, ...flags] of GREP_BOOL_SPECS) {
    for (const fl of flags) {
        BATCH_GREP_BOOL_FLAGS[fl] = [key, true];
        if (fl.length === 2 && fl[0] === "-") COMBINED_GREP_SHORT_FLAGS[fl[1]] = key;
    }
}
const BATCH_GREP_VAL_FLAGS = new Map(GREP_VAL_SPECS.flatMap(([k, ...fls]) => fls.map((f) => [f, k])));
const batchMayWrite = isMutatingBatchSub;

function parseBatchCoalescibleGrep(argv) {
    if (!Array.isArray(argv) || argv[0] !== "grep") return null;
    const st = {
        fixed: false,
        ignoreCase: false,
        wordRegexp: false,
        filesWithMatches: false,
        count: false,
        context: null,
        beforeContext: null,
        afterContext: null,
        maxCount: null,
        maxLines: null,
        maxBytes: null,
        source: null,
        full: false,
        noRefresh: false,
        forceRefresh: false,
        dir: null,
        session: null,
        inScopes: [],
        exts: [],
        positionals: [],
    };
    for (let i = 1; i < argv.length; ) {
        const tok = String(argv[i] ?? "");
        if (!tok) {
            i++;
            continue;
        }
        if (tok === "--") return null;
        if (Object.hasOwn(BATCH_GREP_BOOL_FLAGS, tok)) {
            const [k, v] = BATCH_GREP_BOOL_FLAGS[tok];
            st[k] = v;
            i++;
            continue;
        }
        if (/^-[iFwlcEn]{2,}$/.test(tok)) {
            for (let k = 1; k < tok.length; k++) st[COMBINED_GREP_SHORT_FLAGS[tok[k]]] = true;
            i++;
            continue;
        }
        const eq = tok.indexOf("="),
            valKey = BATCH_GREP_VAL_FLAGS.get(eq > 0 ? tok.slice(0, eq) : tok);
        if (valKey) {
            const val = eq > 0 ? tok.slice(eq + 1) : i + 1 < argv.length ? String(argv[i + 1]) : null;
            if (val === null) return null;
            if (valKey === "in" || valKey === "ext")
                st[valKey === "in" ? "inScopes" : "exts"].push(
                    ...val
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean),
                );
            else st[valKey] = val;
            i = eq > 0 ? i + 1 : i + 2;
            continue;
        }
        if (tok.startsWith("-")) return null;
        st.positionals.push(tok);
        i++;
    }
    if (st.positionals.length !== 1 || st.positionals[0].startsWith("-")) return null;
    const inScopes = [...new Set(st.inScopes)].sort(),
        exts = [...new Set(st.exts)].sort();
    const { noRefresh: _nr, forceRefresh: _fr, positionals: _p, ...keyObj } = st;
    return { ...st, key: JSON.stringify({ ...keyObj, inScopes, exts }), inScopes, exts, pattern: st.positionals[0] };
}

function buildSingleBatchQueueItem(raw, parentSessionId, parentDir) {
    const options = raw.includes("--") ? raw.slice(0, raw.indexOf("--")) : raw;
    const subArgv = [];
    if (parentSessionId && !options.some((a) => a === "--session" || a.startsWith("--session=")))
        subArgv.push("--session", parentSessionId);
    if (parentDir && !options.some((a) => a === "--dir" || a.startsWith("--dir="))) subArgv.push("--dir", parentDir);
    subArgv.push(...raw);
    return { subArgv, cmd: raw[0], isMutating: batchMayWrite(raw[0]), skipPeelScopes: false };
}

function buildCoalescedGrepQueueItem(e, parentSessionId, parentDir) {
    const subArgv = ["grep"];
    if (e.session || parentSessionId) subArgv.push("--session", e.session || parentSessionId);
    if (e.dir || parentDir) subArgv.push("--dir", e.dir || parentDir);
    for (const [k, fl] of GREP_BOOL_SPECS) if (e[k]) subArgv.push(fl);
    for (const [k, fl] of GREP_VAL_SPECS)
        if (k !== "in" && k !== "ext" && k !== "dir" && k !== "session" && e[k] !== null)
            subArgv.push(fl, String(e[k]));
    if (e.source === true) subArgv.push("--source");
    else if (e.source === false) subArgv.push("--no-source");
    for (const sc of e.inScopes) subArgv.push("--in", sc);
    for (const ex of e.exts) subArgv.push("--ext", ex);
    if (e.noRefresh && !e.forceRefresh) subArgv.push("--no-refresh");
    else if (e.forceRefresh) subArgv.push("--refresh");
    subArgv.push("--", ...e.patterns);
    return { subArgv, cmd: "grep", isMutating: false, skipPeelScopes: true };
}

function buildCoalescedBatchQueue(commands, parentSessionId, parentDir) {
    const groupsByKey = new Map(),
        entries = [];
    for (let i = 0; i < commands.length; i++) {
        if (batchMayWrite(commands[i]?.[0])) {
            groupsByKey.clear();
            entries.push({ argv: commands[i] });
            continue;
        }
        const parsed = parseBatchCoalescibleGrep(commands[i]);
        if (!parsed) {
            entries.push({ argv: commands[i] });
            continue;
        }
        const existing = groupsByKey.get(parsed.key);
        if (existing) {
            existing.patterns.push(parsed.pattern);
            if (parsed.forceRefresh) existing.forceRefresh = true;
            if (!parsed.noRefresh) existing.noRefresh = false;
        } else {
            const group = { ...parsed, firstIdx: i, patterns: [parsed.pattern], isGroup: true };
            groupsByKey.set(parsed.key, group);
            entries.push(group);
        }
    }
    return entries.map((e) =>
        !e.isGroup || e.patterns.length < 2
            ? buildSingleBatchQueueItem(e.isGroup ? commands[e.firstIdx] : e.argv, parentSessionId, parentDir)
            : buildCoalescedGrepQueueItem(e, parentSessionId, parentDir),
    );
}

const AGY_PIPE_SAFE_MAX_BYTES = AGY_BATCH_MAX_BYTES;

function normalizeBatchCommandAlias(argv) {
    if (!Array.isArray(argv) || argv.length === 0) return argv;
    if (argv[0] === "skeleton") {
        const rest = argv.slice(1);
        return rest.includes("--skeleton") ? ["read", ...rest] : ["read", "--skeleton", ...rest];
    }
    if (argv[0] === "search") return ["grep", ...argv.slice(1)];
    return argv;
}

function applyBatchReadFlags(argv, { maxLines, full, compactHashes }) {
    if (argv?.[0] !== "read" && argv?.[0] !== "view") return argv;
    const stop = argv.includes("--") ? argv.indexOf("--") : argv.length;
    const options = argv.slice(0, stop);
    const extra = [];
    if (maxLines !== undefined && !options.some((arg) => /^(?:--limit|--max-lines|-n)(?:=|$)/.test(arg)))
        extra.push("--limit", String(maxLines));
    if (full && !options.includes("--full")) extra.push("--full");
    if (compactHashes && !options.includes("--hashes") && !options.includes("--compact-hashes"))
        extra.push("--compact-hashes");
    return extra.length ? [argv[0], ...extra, ...argv.slice(1)] : argv;
}

async function runPartitionedBatchQueue(queue, runItem, concurrency = 4) {
    const results = new Array(queue.length);
    for (let i = 0; i < queue.length; ) {
        if (queue[i].isMutating) {
            results[i] = await runItem(queue[i]);
            i++;
            continue;
        }
        let end = i;
        while (end < queue.length && !queue[end].isMutating) end++;
        if (end - i === 1) {
            results[i] = await runItem(queue[i]);
        } else {
            let cursor = i;
            await Promise.all(
                Array.from({ length: Math.min(concurrency, end - i) }, async () => {
                    while (cursor < end) {
                        const idx = cursor++;
                        results[idx] = await runItem(queue[idx]);
                    }
                }),
            );
        }
        i = end;
    }
    return results;
}

/** Runs the commands of one batch, which share a session and the graphs that were already checked. */
function createBatchRunner(ctx, json) {
    const repoRoot = ctx.cwd ? (nearestPlexerRoot(ctx.cwd, ctx.getGlobalDir?.())?.root ?? ctx.cwd) : null;
    const sessions = batchSessions(ctx.io.sessionCache, json, repoRoot, ctx.getSessionId?.());
    const checkedGraphs = new Set();
    const runner = {
        sessions,
        itemMaxBytes: null,
        batchMeta: null,
        async run(item) {
            if (item.isMutating) checkedGraphs.clear();
            const execCaptured = () =>
                runBatchSubcommandCaptured(ctx, item.subArgv, {
                    sessionCache: sessions.cacheFor(item.isMutating),
                    skipPeelScopes: item.skipPeelScopes,
                    checkedGraphs: item.isMutating ? undefined : checkedGraphs,
                    batchMaxBytes: runner.itemMaxBytes,
                });
            const result = runner.batchMeta
                ? await runWithBatchContext(runner.batchMeta, execCaptured)
                : await execCaptured();
            if (result.exitCode !== 0) checkedGraphs.clear();
            return result;
        },
    };
    return runner;
}

export async function executeBatchAction(ctx, payloadArgs, opts = {}, isInternalBatch = false) {
    const { decodeBatchPayload, poolBatchOutputs, adaptiveBatchMaxBytes, BATCH_READ_MAX_BYTES } = await import(
        "../batch.js"
    );
    const { BATCH_MAX_BYTES } = await import("../../util/truncate.js");
    const runner = createBatchRunner(ctx, opts.json);
    const explicitMaxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256);
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    const compactHashes = Boolean(opts.compactHashes) || process.env.PLEXER_COMPACT_HASHES === "1";
    const withReadFlags = (argv) => applyBatchReadFlags(argv, { maxLines, full: Boolean(opts.full), compactHashes });
    /** The limit for the whole output. Always keep AGY pipe cap active across ALL batch sizes (9500 B). */
    const maxBytesFor = (argvs) => {
        const isAgyPipe = Boolean(ctx.io.antigravityPipeCap || isInternalBatch);
        let maxBytes = explicitMaxBytes ?? adaptiveBatchMaxBytes(argvs, { antigravityPipeCap: false });
        if (opts.full && explicitMaxBytes === undefined) {
            maxBytes = isAgyPipe ? AGY_PIPE_SAFE_MAX_BYTES : Math.max(maxBytes, BATCH_READ_MAX_BYTES);
        }
        if (isAgyPipe && explicitMaxBytes === undefined) {
            maxBytes = AGY_PIPE_SAFE_MAX_BYTES;
        }
        runner.itemMaxBytes = maxBytes > BATCH_MAX_BYTES ? maxBytes : null;
        return maxBytes;
    };

    let stdinText = ctx.io.stdinText ?? "";
    const hasFlagOps = ["read", "view", "grep", "callers", "blast", "files"].some((k) => opts[k]?.length);
    if ((opts.stdin || (!payloadArgs?.length && !hasFlagOps && !process.stdin.isTTY)) && !stdinText) {
        try {
            stdinText = readFileSync(0, "utf8");
        } catch {
            stdinText = "";
        }
    }
    let rawCommands;
    try {
        rawCommands = decodeBatchPayload(payloadArgs, { ...opts, stdinText });
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (opts.json) ctx.outLine(JSON.stringify({ results: [], error: message }));
        else ctx.errLine(`✗ batch: ${message}`);
        ctx.exit(1);
        return;
    }
    if (rawCommands.length === 0) {
        ctx.errLine(
            "✗ batch: no valid commands supplied (pass inline 'cmd1 ;; cmd2', --stdin, newlines, repeated op flags, or JSON array)",
        );
        ctx.exit(1);
        return;
    }
    rawCommands = rawCommands.map(normalizeBatchCommandAlias);
    const maxBytes = maxBytesFor(rawCommands);
    const queue = buildCoalescedBatchQueue(rawCommands.map(withReadFlags), ctx.getSessionId(), ctx.getGlobalDir());
    const batchOpCount = queue.length;
    const batchSoftPerOpBytes = Math.floor(maxBytes / Math.max(1, batchOpCount));
    runner.batchMeta = { batchOpCount, batchSoftPerOpBytes, batchTotalMaxBytes: maxBytes };
    const results = await runPartitionedBatchQueue(queue, runner.run, 4);
    const failed = results.some(({ exitCode }) => exitCode !== 0);
    if (opts.json) {
        const jsonResults = results.map(({ exitCode, stdout, stderr }, i) => ({
            cmd: queue[i].cmd,
            argv: queue[i].subArgv,
            exitCode,
            stdout,
            stderr,
        }));
        ctx.outLine(JSON.stringify({ results: jsonResults }, null, 2));
        if (failed) ctx.exit(1);
        return;
    }
    const errors = results.map(({ stderr }) => stderr.trimEnd()).filter(Boolean);
    const blocks = results.map(({ stdout }) => stdout.trimEnd()).filter(Boolean);
    if (errors.length > 0) ctx.writeErr(`${errors.join("\n")}\n`);
    const pooled = poolBatchOutputs(blocks, maxBytes, runner.sessions.onTruncate);
    await runner.sessions.commit();
    if (pooled) ctx.writeOut(pooled);
    if (failed) ctx.exit(1);
}

export async function executeHealthAction(ctx, restArgs, opts) {
    const repoRoot = resolve(ctx.cwd, ctx.queryRoot(undefined));
    const { runHealthCli } = await import("../../health/cli.js");
    const code = await runHealthCli(restArgs, {
        repoRoot,
        contextDir: ctx.getGlobalDir(),
        cwd: ctx.cwd,
        stdout: { write: (s) => ctx.writeOut(s) },
        stderr: { write: (s) => ctx.writeErr(s) },
        json: Boolean(opts.json),
        refresh: () => ctx.refreshBefore(repoRoot, {}, { bounded: true }),
    });
    if (typeof code === "number" && code !== 0) ctx.exit(code);
}

export async function executeVizAction(ctx, dirArg, opts) {
    let tabs;
    if (opts.tabs !== undefined) {
        tabs = [
            ...new Set(
                opts.tabs
                    .split(",")
                    .map((t) => (t.trim() === "modules" ? "files" : t.trim()))
                    .filter(Boolean),
            ),
        ];
        const bad = tabs.filter((t) => !VIZ_TABS.includes(t));
        if (bad.length > 0 || tabs.length === 0) {
            ctx.errLine(
                `✗ --tabs takes a comma-separated subset of ${VIZ_TABS.join(", ")}${bad.length ? ` — got "${bad.join('", "')}"` : ""}`,
            );
            ctx.exit(1);
            return;
        }
    }
    const root = resolve(ctx.cwd, ctx.queryRoot(dirArg)),
        contextDir = contextDirFor(root, ctx.getGlobalDir());
    if (!existsSync(contextDir)) {
        ctx.errLine(`✗ no context graph at ${contextDir} — run \`plexer build\` first`);
        ctx.exit(1);
        return;
    }
    if (opts.export) {
        const { exportViz } = await import("../../viz/export.js");
        const out = exportViz({
            rootDir: root,
            contextDir,
            viewerDir: VIEWER_DIR,
            outDir: resolve(ctx.cwd, opts.export),
            repoName: root.split(/[\\/]/).pop(),
            subtitle: opts.title,
            tabs,
        });
        const parts = [
            ...(out.contextNodes > 0 ? [`${out.contextNodes} areas`] : []),
            ...(out.codeNodes > 0 || (out.contextNodes === 0 && !out.hasTreemap)
                ? [`${out.codeNodes} code nodes`]
                : []),
            ...(out.hasTreemap ? ["treemap"] : []),
        ];
        return ctx.outLine(`plexer viz → ${out.file} (${Math.round(out.bytes / 1024)} kB, ${parts.join(", ")})`);
    }
    const rawPort = String(opts.port ?? "4400").trim(),
        portNum = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        ctx.errLine(`✗ invalid --port "${rawPort}" (expected integer 1–65535)`);
        ctx.exit(1);
        return;
    }
    const { sqliteHasGraph } = await import("../../storage/sqlite-store.js");
    if (!sqliteHasGraph(contextDir) && !existsSync(join(contextDir, ".graph"))) {
        ctx.errLine(
            `! no codebase graph found at ${join(contextDir, ".cache", "index.sqlite")} — run \`plexer build\` to populate Files/Symbols`,
        );
    }
    const { startVizServer } = await import("../../viz/serve.js");
    const srv = await startVizServer({
        root,
        contextDir,
        viewerDir: VIEWER_DIR,
        port: portNum,
        repoName: root.split(/[\\/]/).pop(),
    });
    ctx.outLine(`plexer viz → ${srv.url}  (ctrl-c to stop)`);
    const origClose = srv.close.bind(srv);
    const detachSignals = () => {
        process.off("SIGINT", stopViz);
        process.off("SIGTERM", stopViz);
    };
    const stopViz = () => srv.close().finally(() => ctx.exit(0));
    srv.close = async () => {
        detachSignals();
        return origClose();
    };
    process.once("SIGINT", stopViz);
    process.once("SIGTERM", stopViz);
    if (
        opts.open &&
        !process.env.CI &&
        !(process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
    ) {
        const { spawn } = await import("node:child_process");
        const isWin = process.platform === "win32";
        const child = spawn(
            process.platform === "darwin" ? "open" : isWin ? "rundll32" : "xdg-open",
            isWin ? ["url.dll,FileProtocolHandler", srv.url] : [srv.url],
            { stdio: "ignore", detached: true },
        );
        child.on("error", () => {});
        child.unref();
    }
}

export async function executeMcpAction(ctx, dirArg, opts) {
    (await import("../../mcp/server.js")).startMcpServer(
        ctx.queryRoot(dirArg),
        ctx.getGlobalDir(),
        ctx.currentVersion,
        { codeMode: !opts.legacyTools, legacyTools: Boolean(opts.legacyTools) },
    );
}

async function resolveValidatedAgentIds(ctx, rawAgents) {
    if (!Array.isArray(rawAgents) || rawAgents.length === 0) return null;
    const { allHostIds } = await import("../../hosts/registry.js");
    const { ids, unknown } = parseAndNormalizeAgentIds(rawAgents, allHostIds());
    if (unknown.length > 0) {
        ctx.errLine(`✗ unknown agent: ${unknown.join(", ")} (known: ${KNOWN_AGENT_LIST})`);
        ctx.exit(1);
        return null;
    }
    return ids;
}

export async function runGlobalOnlyInit(ctx, home, opts, explicitMcp) {
    const { globalSetupTargets, runGlobalSetup } = await import("../../hosts/setup.js");
    const setupOpts = {
        home,
        agents: await resolveValidatedAgentIds(ctx, opts.agents),
        bin: opts.bin,
        skills: opts.skills,
        hooks: opts.hooks,
        mcp: explicitMcp,
    };
    if (opts.json && !opts.check) {
        ctx.errLine("Use --json with setup --check.");
        return ctx.exit(1);
    }
    if (opts.dryRun && !opts.check) {
        for (const w of globalSetupTargets(setupOpts)) ctx.outLine(`${w.hostId}: ${w.path} (${w.what})`);
        return;
    }
    if (!opts.check) {
        const res = runGlobalSetup(setupOpts);
        for (const item of [...res.bin, ...res.skills, ...res.hooks, ...res.mcp])
            ctx.outLine(`${item.action}: ${item.path}`);
    }
    await reportHostSetup(ctx, setupOpts, opts);
}

async function reportHostSetup(ctx, setupOpts, opts) {
    const { verifySetup } = await import("../../hosts/verify.js");
    const report = verifySetup(setupOpts);
    if (!opts.check && !report.components.length) return;
    if (!report.components.length)
        report.notes.push("Select a component with --agents codex,antigravity,claude,gemini and optionally --mcp.");
    if (
        report.components.some(
            (c) => c.status === "stale" || (c.status === "missing" && c.id !== "codex-home" && c.id !== "claude-home"),
        )
    ) {
        const hostForId = (id) =>
            id.startsWith("antigravity")
                ? "antigravity"
                : id.startsWith("claude")
                  ? "claude"
                  : id.startsWith("gemini")
                    ? "gemini"
                    : "codex";
        const hosts = [
            ...new Set(
                report.components
                    .filter(
                        (c) =>
                            c.status === "stale" ||
                            (c.status === "missing" && c.id !== "codex-home" && c.id !== "claude-home"),
                    )
                    .map((c) => hostForId(c.id)),
            ),
        ];
        const flags = [
            setupOpts.mcp && "--mcp",
            opts.hooks === false && "--no-hooks",
            opts.skills === false && "--no-skills",
        ].filter(Boolean);
        report.notes.push(`Repair with plexer setup --no-bin --agents ${hosts.join(",")} ${flags.join(" ")}`.trim());
    }
    if (opts.json) ctx.outLine(JSON.stringify(report));
    else {
        for (const c of report.components) ctx.outLine(`${c.id} ${c.status} (${c.path})`);
        ctx.errLine(["Host activation unverified.", ...report.notes].join(" "));
    }
    if (opts.check && !report.ok) ctx.exit(1);
}

export async function executeInitCommand(ctx, dir, opts) {
    if (opts.listAgents) {
        for (const id of (await import("../../hosts/registry.js")).allHostIds()) ctx.outLine(id);
        return;
    }
    const allowGlobal = opts.global !== false,
        explicitMcp = ctx.explicitOpts.has("mcp") ? opts.mcp : undefined,
        home = homedir();
    if (ctx.explicitOpts.has("global") && opts.global === true) {
        const ignored = [];
        if (opts.allAgents) ignored.push("--all-agents");
        if (ctx.explicitOpts.has("build") && opts.build === false) ignored.push("--no-build");
        if (ctx.explicitOpts.has("statusline") && opts.statusline === false) ignored.push("--no-statusline");
        if (ignored.length > 0) ctx.errLine(`⚠ --global ignores flags for a single repository: ${ignored.join(", ")}`);
        return runGlobalOnlyInit(ctx, home, opts, explicitMcp);
    }
    const [{ planInit, selectedWrites }, { globalSetupTargets, runGlobalSetup }] = await Promise.all([
        import("../../hosts/plan.js"),
        import("../../hosts/setup.js"),
    ]);
    const repo = resolve(ctx.cwd, dir || "."),
        plan = planInit(repo, { home });
    const ids =
        (await resolveValidatedAgentIds(ctx, opts.agents)) ??
        (opts.allAgents ? plan.map((p) => p.id) : plan.filter((p) => p.detected).map((p) => p.id));
    const gOpts = { home, agents: ids, bin: opts.bin, skills: opts.skills, hooks: opts.hooks, mcp: explicitMcp };
    if (opts.dryRun) {
        const seen = new Set();
        const items = [
            ...(allowGlobal && ids.length > 0 ? globalSetupTargets(gOpts) : []),
            ...selectedWrites(plan, ids, {
                global: allowGlobal,
                mcp: explicitMcp,
                hooks: opts.hooks,
                skills: opts.skills,
            }),
        ];
        for (const w of items)
            if (!seen.has(w.path)) {
                seen.add(w.path);
                ctx.outLine(`${w.hostId}: ${w.path} (${w.what})`);
            }
        return;
    }
    if (ids.length === 0) return ctx.errLine("· no agents selected — nothing written");
    if (allowGlobal) runGlobalSetup(gOpts);
    const [
        { isWorkspaceBuildRoot },
        { discoverWorkspaceChildren },
        { buildGraphIfMissing, runInit },
        { statuslineWanted },
        { runHostsInit },
        { runRetract },
    ] = await Promise.all([
        import("../../workspace/workspace.js"),
        import("../../graph/scope-discovery.js"),
        import("../../claude/init.js"),
        import("../../claude/settings-merge.js"),
        import("../../hosts/init.js"),
        import("../../hosts/retract.js"),
    ]);
    const targets = [
        repo,
        ...(isWorkspaceBuildRoot(repo, ctx.getGlobalDir())
            ? discoverWorkspaceChildren(repo).map((c) => join(repo, c))
            : []),
    ];
    const wantClaude = ids.includes("claude"),
        others = ids.filter((id) => id !== "claude");
    for (const target of targets) {
        runRetract(target, { home, apply: true, global: false, cache: false, exclude: ids });
        if (wantClaude)
            runInit(target, {
                build: opts.build,
                cliPath: CLI_BIN_PATH,
                statusline: statuslineWanted({ statusline: opts.statusline }),
                mcp: explicitMcp,
                hooks: opts.hooks,
                skills: opts.skills,
                global: false,
                home,
            });
        if (others.length > 0)
            runHostsInit(target, {
                agents: others,
                home,
                mcp: explicitMcp,
                hooks: opts.hooks,
                skills: opts.skills,
                global: false,
                globalPluginInstalled: allowGlobal,
            });
        if (!wantClaude) buildGraphIfMissing(target, { build: opts.build, cliPath: CLI_BIN_PATH });
    }
    if (allowGlobal && ids.some((id) => id === "agents" || id === "antigravity" || id === "claude" || id === "gemini"))
        await reportHostSetup(ctx, gOpts, opts);
    ctx.errLine(`Repository setup finished for ${ids.join(", ")} in ${repo}`);
}

export async function executeRetractCommand(ctx, dir, opts) {
    const { planRetract, runRetract, changed } = await import("../../hosts/retract.js");
    const repo = resolve(ctx.cwd, dir || "."),
        common = { home: homedir(), global: opts.global, cache: !opts.keepCache };
    const dryRun = !opts.yes || opts.dryRun;
    const entries = changed(dryRun ? planRetract(repo, common) : runRetract(repo, { ...common, apply: true }));
    if (opts.json) return ctx.outLine(JSON.stringify({ dryRun, entries }, null, 2));
    for (const r of entries) ctx.errLine(`${dryRun ? "would remove" : "removed"}: ${r.path} (${r.what})`);
    ctx.errLine(dryRun ? "\nDry run — nothing was touched. Re-run with -y to remove." : "\n✓ plexer wiring removed.");
}

export async function executeExecAction(ctx, cmdArgs, opts) {
    const { runExecCommand } = await import("../../exec/run.js");
    const execCwd = opts.cwd ? resolve(ctx.cwd, opts.cwd) : ctx.cwd;
    const batchMeta = ctx.io.inBatch ? getBatchContext() : null;
    const batchCapBytes =
        ctx.io.inBatch &&
        !opts.raw &&
        !opts.maxBytes &&
        batchMeta &&
        batchMeta.batchOpCount >= 2 &&
        batchMeta.batchTotalMaxBytes
            ? Math.max(256, Math.min(3600, Math.floor(batchMeta.batchTotalMaxBytes * 0.55)))
            : null;
    const passthrough = [
        "--cwd",
        execCwd,
        ...(opts.raw ? ["--raw"] : []),
        ...(opts.cache === false ? ["--no-cache"] : []),
    ];
    const effectiveMaxBytes = opts.maxBytes ?? (batchCapBytes !== null ? String(batchCapBytes) : undefined);
    for (const [val, f] of [
        [effectiveMaxBytes, "--max-bytes"],
        [opts.maxLines, "--max-lines"],
        [opts.sh, "--sh"],
        [opts.b64, "--b64"],
    ])
        if (val) passthrough.push(f, String(val));
    if (cmdArgs?.length) passthrough.push("--", ...cmdArgs);
    const cacheIo =
        ctx.io.cacheGet || ctx.io.cacheSet
            ? {
                  ...(ctx.io.cacheGet ? { cacheGet: ctx.io.cacheGet } : {}),
                  ...(ctx.io.cacheSet ? { cacheSet: ctx.io.cacheSet } : {}),
              }
            : process.env.PLEXER_NO_DAEMON === "1" || ctx.globalOpts?.daemon === false
              ? {}
              : (await import("../../util/socket-path.js")).createExecDaemonCacheClient(
                    (cwd) => nearestPlexerRoot(cwd)?.root,
                );
    const res = await runExecCommand(passthrough, {
        ...cacheIo,
        antigravityPipeCap: Boolean(ctx.io.antigravityPipeCap),
        ...(batchCapBytes !== null ? { batchCapBytes } : {}),
        out: (s) => ctx.writeOut(s),
        err: (s) => ctx.writeErr(s),
    });
    if (res.exitCode !== 0) ctx.exit(res.exitCode);
}

export async function executeConfigAction(ctx, action, key, value, opts) {
    const mod = await import("../../config/middleware.js");
    const repoRoot = opts.global ? null : resolveQueryRootDir(ctx.io, ctx.getGlobalDir, ".");
    const cfgOpts = { global: Boolean(opts.global), repoRoot, overrideDir: ctx.getGlobalDir() };
    if (action === "reset") {
        const r = mod.resetMiddlewareConfig(cfgOpts);
        return ctx.outLine(opts.json ? JSON.stringify(r, null, 2) : `Reset middleware config (${r.path})`);
    }
    if (action === "set") {
        if (!key || value === undefined) {
            ctx.errLine("Usage: plexer config set <key> <value> [--global]");
            ctx.exit(1);
            return;
        }
        const r = mod.setMiddlewareConfigValue(key, value, cfgOpts);
        return ctx.outLine(opts.json ? JSON.stringify(r, null, 2) : `Set ${r.key}=${r.value} (${r.path})`);
    }
    const cfg = mod.loadMiddlewareConfig(repoRoot, { overrideDir: ctx.getGlobalDir() });
    const name = action === "get" ? key : action === "list" ? undefined : action;
    if (name && !Object.hasOwn(cfg, name)) {
        ctx.errLine(`Unknown config key: ${name}`);
        ctx.exit(1);
        return;
    }
    if (name) return ctx.outLine(opts.json ? JSON.stringify({ [name]: cfg[name] }) : String(cfg[name]));
    if (opts.json) return ctx.outLine(JSON.stringify(cfg, null, 2));
    for (const [k, v] of Object.entries(cfg)) ctx.outLine(`${k}=${v}`);
}

export async function executeLearnAction(ctx, posArgs, opts) {
    const action = String(posArgs?.[0] || "list")
        .trim()
        .toLowerCase();
    const rest = (posArgs?.slice(1) ?? []).filter((x) => x !== undefined && x !== null).map(String);
    const repoRoot = resolveQueryRootDir(ctx.io, ctx.getGlobalDir, ".");
    const outDir = contextDirFor(repoRoot, ctx.getGlobalDir());
    const mod = await import("../../storage/learnings.js");
    const scopePath = String(opts.file || opts.scope || "").trim();
    const symbol = String(opts.symbol || "").trim();

    if (action === "add") {
        const note = rest.join(" ").trim();
        if (!note) {
            ctx.errLine(
                'Usage: plexer learn add "<note>" --file <path> [--symbol <name>] [--kind invariant|pitfall|decision|note]',
            );
            return ctx.exit(1);
        }
        const res = mod.addGraphLearning(outDir, { scopePath, symbol, kind: opts.kind, note });
        if (!res.ok) {
            ctx.errLine(`✗ ${res.error || "failed to save learning"}`);
            return ctx.exit(1);
        }
        if (opts.json) return ctx.outLine(JSON.stringify(res, null, 2));
        const anchor = [res.learning.scope_path, res.learning.symbol].filter(Boolean).join(":");
        return ctx.outLine(
            `✓ saved learning #${res.learning.id}${anchor ? ` (${anchor})` : ""} [${res.learning.kind}]`,
        );
    }

    if (action === "remove" || action === "rm" || action === "delete") {
        const id = rest[0];
        if (!id) {
            ctx.errLine("Usage: plexer learn remove <id>");
            return ctx.exit(1);
        }
        const res = mod.removeGraphLearning(outDir, id);
        if (opts.json) return ctx.outLine(JSON.stringify(res, null, 2));
        if (!res.ok || res.removed === 0) {
            ctx.errLine(`✗ learning #${id} not found`);
            return ctx.exit(1);
        }
        return ctx.outLine(`✓ removed learning #${id}`);
    }

    if (action !== "list" && action !== "ls") {
        ctx.errLine(`Unknown learn action: ${action} (expected add, list, or remove)`);
        return ctx.exit(1);
    }

    const limit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1) ?? 50;
    const rows = mod.listGraphLearnings(outDir, { scopePath, symbol, limit });
    if (opts.json) return ctx.outLine(JSON.stringify({ learnings: rows }, null, 2));
    if (rows.length === 0) return ctx.outLine("No learnings recorded.");
    for (const r of rows) {
        const anchor = [r.scope_path, r.symbol].filter(Boolean).join(":");
        ctx.outLine(`#${r.id} [${r.kind}]${anchor ? ` ${anchor} —` : ""} ${r.note}`);
    }
}
