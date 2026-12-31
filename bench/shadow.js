/**
 * Opt-in native shadow-checker benchmark suite (`--suite shadow`).
 *
 * Isolates sub-second native checkers (`tsgo`, Astral `ty`, `/usr/bin/luau-analyze`) strictly inside
 * `~/.cache/plexer-bench/native-checkers/` so default PATH and pure-static suites (`--suite drift`) stay untouched.
 * Measures static-only vs static+shadow break recall, harmless false alarms (must be 0), hook sync latency (~0 ms),
 * and background shadow check latency (p50/p95 ms) through real `LspPool` + `lsp-delta.js` (`PostToolUse` + `Stop`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { CACHE, checkout, CORPUS, pinnedCommit, repository } from "./corpus.js";
import { asEditCall, claimLines, filesIn, loadDrift, sampleOf, scoreDrift, textOf } from "./drift.js";
import { quantile } from "./stats.js";
import { TOOLS } from "./tools/index.js";
import { COVERS } from "./truth/checkers.js";
import { applyLineChange, lineChange } from "./truth/edits.js";

export const NATIVE_CHECKERS_DIR = join(CACHE, "native-checkers");
const SHADOW_TIMEOUT_MS = 4000;
const SHADOW_POLL_MS = 10;

const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** Returns the isolated native-checker bin directories inside `~/.cache/plexer-bench/native-checkers/`. */
export function nativeCheckerPathDirs(baseDir = NATIVE_CHECKERS_DIR) {
    return [join(baseDir, "bin"), join(baseDir, "node_modules", ".bin")];
}

/**
 * Builds an isolated process env that injects ONLY `native-checkers/{bin,node_modules/.bin}` plus standard
 * system paths (`/usr/local/bin:/usr/bin:/bin`) and a sterile `HOME`, keeping host user tool dirs out of scope.
 */
export function buildShadowEnv(plexerEnv, tmpDir, { nativeDir = NATIVE_CHECKERS_DIR, extraPathDirs = [] } = {}) {
    const sysPath = process.platform === "win32" ? process.env.PATH || "" : "/usr/local/bin:/usr/bin:/bin";
    const pathParts = [...nativeCheckerPathDirs(nativeDir), sysPath, ...extraPathDirs].filter(Boolean);
    return {
        ...plexerEnv,
        HOME: tmpDir,
        TMPDIR: tmpDir,
        PLEXER_NO_DAEMON: "1",
        PATH: pathParts.join(delimiter),
    };
}

/** Reads a short checker version label without throwing on tools (like `luau-analyze`) that reject `--version`. */
export function probeCheckerVersion(command, binPath) {
    if (!binPath) return `${command} (missing)`;
    try {
        const out = execFileSync(binPath, ["--version"], {
            encoding: "utf8",
            timeout: 5000,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const first = String(out || "")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean);
        if (first) {
            const clean = first.replace(/^Version\s+/i, "");
            return clean.toLowerCase().startsWith(command.toLowerCase()) ? clean : `${command} ${clean}`;
        }
    } catch {
        /* Some native checkers like luau-analyze do not implement --version */
    }
    return `${command} (${binPath})`;
}

function touchedRanges(before, after) {
    const [head, , lines] = lineChange(before, after);
    const start = Math.max(1, head + 1);
    const end = Math.max(start, head + Math.max(1, lines.length));
    return [[start, end]];
}

function collectGraphImporters(graph, rel, limit = 16) {
    if (!graph?._inEdges || !graph?._byId || !rel) return [];
    const targetRel = String(rel).replace(/\\/g, "/").replace(/^\.\//, "");
    const targetIds = new Set([targetRel]);
    for (const node of graph._nodesByPath?.get(targetRel) ?? []) {
        if (node?.id) targetIds.add(node.id);
    }
    const relations = new Set(["imports", "calls", "references", "extends", "implements"]);
    const found = new Set();
    for (const id of targetIds) {
        for (const edge of graph._inEdges.get(id) ?? []) {
            if (edge.relation && !relations.has(edge.relation)) continue;
            const srcNode = graph._byId.get(edge.source);
            const srcRel = String(srcNode?.path ?? String(edge.source ?? "").split("#")[0])
                .replace(/\\/g, "/")
                .replace(/^\.\//, "");
            if (!srcRel || srcRel === targetRel) continue;
            found.add(srcRel);
            if (found.size >= limit) return [...found];
        }
    }
    return [...found];
}

function groupByFile(diagnostics) {
    const map = new Map();
    for (const d of diagnostics ?? []) {
        if (!d?.file) continue;
        const list = map.get(d.file) ?? [];
        list.push(d);
        map.set(d.file, list);
    }
    return map;
}

async function waitForShadowVersion(pool, root, rel, targetVersion, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const cached = pool.getCachedDiagnostics(root, rel);
        if (cached?.warm && cached.source === "shadow" && (cached.version ?? 0) >= targetVersion) {
            return { ready: true, cached };
        }
        await new Promise((r) => setTimeout(r, SHADOW_POLL_MS));
    }
    return { ready: false, cached: pool.getCachedDiagnostics(root, rel) };
}

/** Summarizes per-edit shadow benchmark rows into report metrics. */
export function summarizeShadowRows(rows, checker) {
    const staticOnly = scoreDrift(rows, "staticClaimed");
    const shadowOnly = scoreDrift(rows, "shadowClaimed");
    const combined = scoreDrift(rows, "combinedClaimed");
    const harmlessQuiet = rows.filter((r) => !r.broken.length && !r.unsure.length && !r.ownErrors);
    const shadowOwnNotes = harmlessQuiet.filter((r) => r.shadowAnyAlarm && !(r.shadowClaimed?.length > 0)).length;
    const latencies = rows.filter((r) => !r.timedOut && Number.isFinite(r.shadowMs)).map((r) => r.shadowMs);
    const syncs = rows.filter((r) => Number.isFinite(r.hookSyncMs)).map((r) => r.hookSyncMs);
    const timeouts = rows.filter((r) => r.timedOut).length;
    const real = rows.filter((r) => r.kind === "real");
    const generated = rows.filter((r) => r.kind !== "real");
    return {
        checker,
        edits: rows.length,
        realEdits: real.length,
        generatedEdits: generated.length,
        staticOnly,
        shadowOnly,
        combined,
        harmless: {
            quiet: harmlessQuiet.length,
            staticAlarms: staticOnly.alarms,
            shadowAlarms: shadowOnly.alarms,
            totalAlarms: combined.alarms,
            shadowOwnNotes,
        },
        latencyMs: {
            p50: latencies.length ? Math.round(quantile(latencies, 0.5)) : null,
            p95: latencies.length ? Math.round(quantile(latencies, 0.95)) : null,
            max: latencies.length ? Math.round(Math.max(...latencies)) : null,
            count: latencies.length,
            timeouts,
        },
        hookSyncMs: {
            p50: syncs.length ? Number(quantile(syncs, 0.5).toFixed(2)) : null,
            p95: syncs.length ? Number(quantile(syncs, 0.95).toFixed(2)) : null,
            max: syncs.length ? Number(Math.max(...syncs).toFixed(2)) : null,
        },
        rows,
    };
}

/** Sends static-only Claude Edit + Stop hook events (no lspPool) to establish the pure-static baseline. */
async function runStaticHooks(dispatchHostEvent, root, sessionId, path, texts) {
    const options = {
        sessionStore: new Map(),
        captureStdout: true,
        warmContracts: false,
        scheduleRefresh: () => {},
        envFlags: {},
    };
    const send = async (event, input) =>
        textOf(
            await dispatchHostEvent(event, { session_id: sessionId, prompt_id: "p1", cwd: root, ...input }, options),
        );
    const replies = [];
    for (let step = 1; step < texts.length; step++) {
        const originalFile = texts[step - 1];
        const call = asEditCall(originalFile, texts[step]);
        writeFileSync(path, texts[step]);
        replies.push(
            await send("post-edit", {
                hook_event_name: "PostToolUse",
                tool_name: "Edit",
                tool_input: { file_path: path, old_string: call.old_string, new_string: call.new_string },
                tool_response: {
                    filePath: path,
                    oldString: call.old_string,
                    newString: call.new_string,
                    originalFile,
                },
            }),
        );
    }
    const stop = await send("stop", { hook_event_name: "Stop", stop_hook_active: false });
    return { replies, stop };
}

/** Runs the opt-in shadow benchmark for one project and returns aggregated + per-edit results. */
export async function runShadow(name, { tool = "plexer", limit } = {}) {
    const plexer = TOOLS[tool];
    const allEdits = loadDrift(name).edits;
    const edits = limit ? sampleOf(allEdits, limit) : allEdits;
    const tmpDir = join(CACHE, "tmp", `${tool}-shadow-${name}`);
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });

    // Isolate environment strictly inside shadow suite; never pollutes default PATH or drift suite.
    const extraPathDirs = [];
    if (process.platform !== "win32" && existsSync(process.execPath)) {
        const nodeBinDir = join(tmpDir, "node-bin");
        mkdirSync(nodeBinDir, { recursive: true });
        symlinkSync(process.execPath, join(nodeBinDir, "node"));
        extraPathDirs.push(nodeBinDir);
    }
    for (const key of Object.keys(process.env)) if (!/^(?:PLEXER_BENCH|LANG)/.test(key)) delete process.env[key];
    Object.assign(process.env, buildShadowEnv(plexer.env, tmpDir, { extraPathDirs }));

    const load = (path) => import(pathToFileURL(join(plexer.source, "src", path)));
    const [
        { dispatchHostEvent },
        { buildGraph },
        { loadGraphCached },
        { warmAstSlopModule },
        { warmGrammars },
        { createLspPool },
        { clearBinaryCache, detectNativeShadowTarget },
        { collectPostEditLspAdvisory, drainPendingLspDiagnostics },
    ] = await Promise.all([
        load("hooks/dispatch.js"),
        load("graph/build.js"),
        load("context/graph-store.js"),
        load("hooks/engine/ast-guard.js"),
        load("graph/grammars.js"),
        load("lsp/pool.js"),
        load("lsp/registry.js"),
        load("hooks/engine/lsp-delta.js"),
    ]);

    clearBinaryCache();
    const sampleExts = [...new Set(edits.map((e) => e.file))].filter(
        (file, i, all) => all.findIndex((other) => extname(other) === extname(file)) === i,
    );
    await Promise.all([warmAstSlopModule(), warmGrammars(sampleExts)]);

    const { lang } = CORPUS[name];
    const source = repository(name);
    const pinned = pinnedCommit(name);
    const age = new Map(
        git(source, "rev-list", "HEAD")
            .trim()
            .split("\n")
            .map((sha, i) => [sha, i]),
    );
    const order = [...edits.keys()].sort(
        (a, b) => (edits[a].commit ? age.get(edits[a].commit) : -1) - (edits[b].commit ? age.get(edits[b].commit) : -1),
    );

    const rows = [];
    let root = null;
    let at = null;
    let files = null;
    let graph = null;
    let pool = null;
    let checker = null;
    let repoBaselineByFile = null;
    let perFileBaselineCache = null;

    const cleanupPool = async () => {
        if (pool) {
            await pool.shutdownAll();
            pool = null;
        }
    };

    try {
        for (const i of order) {
            const edit = edits[i];
            const start = edit.commit ? `${edit.commit}^` : pinned;
            if (start !== at) {
                await cleanupPool();
                root = checkout(name, `${tool}-shadow`, start);
                const cachedDeps = join(NATIVE_CHECKERS_DIR, "deps", name, "node_modules");
                if (existsSync(cachedDeps) && !existsSync(join(root, "node_modules"))) {
                    symlinkSync(cachedDeps, join(root, "node_modules"));
                }
                files = new Set(git(root, "ls-files").split("\n").filter(Boolean));
                await buildGraph(root, { quiet: true, lockTimeoutMs: 120_000 });
                graph = loadGraphCached(join(root, "plexer"), { repoRoot: root });
                pool = createLspPool({
                    maxServers: 1,
                    idleMs: 60_000,
                    shadowOnly: true,
                    shadowCheckTimeoutMs: SHADOW_TIMEOUT_MS,
                });
                const target = detectNativeShadowTarget(root, edit.file);
                if (!target?.cliCmd) {
                    throw new Error(`No native shadow checker detected for ${name} (${lang}) at ${root}`);
                }
                checker ??= {
                    tool: target.cliCmd.command,
                    bin: target.cliCmd.bin,
                    version: probeCheckerVersion(target.cliCmd.command, target.cliCmd.bin),
                    lang,
                };
                // Workspace-wide baseline (tsgo/ty) seeds all files once per checkout and warms tsgo .tsbuildinfo.
                if (lang === "typescript" || lang === "python") {
                    const baseRes = await pool.runDiagnostics(root, { preferLsp: false, timeoutMs: 15_000 });
                    repoBaselineByFile = groupByFile(baseRes.diagnostics);
                } else {
                    repoBaselineByFile = null;
                }
                perFileBaselineCache = new Map();
                at = start;
            }

            const filePath = join(root, edit.file);
            const before = readFileSync(filePath, "utf8");
            const after = edit.commit
                ? git(source, "show", `${edit.commit}:${edit.file}`)
                : applyLineChange(before, edit.change);
            if (before === after) continue;

            const texts = [before, after];
            const relatedFiles = collectGraphImporters(graph, edit.file, 16);

            // Seed clean pre-edit baseline for edited file + 1-hop importers (mirrors a warm session prior to edit).
            let baselineMap = repoBaselineByFile;
            if (!baselineMap) {
                const cacheKey = `${edit.file}|${relatedFiles.join(",")}`;
                baselineMap = perFileBaselineCache.get(cacheKey);
                if (!baselineMap) {
                    const baseRes = await pool.runDiagnostics(root, {
                        file: edit.file,
                        preferLsp: false,
                        relatedFiles,
                        timeoutMs: 15_000,
                    });
                    baselineMap = groupByFile(baseRes.diagnostics);
                    perFileBaselineCache.set(cacheKey, baselineMap);
                }
            }
            for (const rel of [edit.file, ...relatedFiles]) {
                pool.seedShadowBaseline(root, rel, baselineMap.get(rel) ?? []);
            }

            // 1. Static-only pass (identical to drift.js "tool" way, zero LSP/shadow involvement)
            await buildGraph(root, { quiet: true, lockTimeoutMs: 120_000 });
            const { replies: staticReplies, stop: staticStop } = await runStaticHooks(
                dispatchHostEvent,
                root,
                `shadow-static-${name}-${i}`,
                filePath,
                texts,
            );

            // 2. Shadow pass on the final edited state (`after` is already on disk from runStaticHooks)
            const agyState = {};
            const touched = touchedRanges(before, after);
            const tHook = performance.now();
            const immediate = collectPostEditLspAdvisory({
                repoRoot: root,
                absRoot: root,
                rel: edit.file,
                afterText: after,
                touchedLines: touched,
                agyState,
                graph,
                opts: { lspPool: pool, shadowCheckTimeoutMs: SHADOW_TIMEOUT_MS },
            });
            const hookSyncMs = performance.now() - tHook;
            const pending = agyState.pendingLspFiles?.[0] ?? null;
            let timedOut = false;
            let shadowMs = hookSyncMs;
            let drained = [];
            if (pending?.shadow && pending.shadowTargetVersion != null) {
                const waited = await waitForShadowVersion(
                    pool,
                    root,
                    edit.file,
                    pending.shadowTargetVersion,
                    SHADOW_TIMEOUT_MS + 500,
                );
                shadowMs = performance.now() - tHook;
                timedOut = !waited.ready;
                if (waited.ready) {
                    drained = drainPendingLspDiagnostics(agyState, {
                        lspPool: pool,
                        errorsOnly: true,
                        requireDeltaBasis: true,
                    });
                }
            }
            const shadowNotes = [immediate, ...drained].filter(Boolean);
            const shadowNote = shadowNotes.join("\n");

            // Restore clean file state before next edit
            writeFileSync(filePath, before);

            const otherJudged = (set) => [...set].filter((f) => f !== edit.file && COVERS[lang].test(f));
            const staticClaimText = [claimLines(staticReplies.at(-1) ?? ""), staticStop].filter(Boolean).join("\n");
            const staticClaimed = otherJudged(filesIn(staticClaimText, files));
            const shadowClaimed = otherJudged(filesIn(shadowNote, files));
            const combinedClaimed = [...new Set([...staticClaimed, ...shadowClaimed])];

            rows.push({
                kind: edit.kind ?? "real",
                harmless: edit.harmless ?? false,
                file: edit.file,
                commit: edit.commit,
                broken: Object.keys(edit.breaks),
                unsure: edit.unsure ?? [],
                ownErrors: edit.ownErrors ?? false,
                staticClaimed,
                shadowClaimed,
                combinedClaimed,
                shadowAnyAlarm: shadowNotes.length > 0,
                hookSyncMs: Number(hookSyncMs.toFixed(2)),
                shadowMs: Math.round(shadowMs),
                timedOut,
                shadowNote,
            });
        }
    } finally {
        await cleanupPool();
    }

    return summarizeShadowRows(rows, checker);
}
