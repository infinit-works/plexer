/**
 * `build`, `check`, `batch`, `health`, `viz`, `mcp`, `init`, `setup`,
 * `uninstall`, `exec`, and `config` CLI command handlers (`src/cli/commands/admin.js`).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contextDirFor } from "../../context/node-file.js";
import { nearestPlexerRoot } from "../../graph/root.js";
import { normalizePathPrefix } from "../../util/paths.js";
import { parseNonNegIntOption, resolveQueryRootDir } from "./context.js";

const VIZ_TABS = ["context", "code", "files", "symbols", "outline", "treemap"];
const KNOWN_AGENT_LIST = "codex (agents), adal, cursor, gemini, grok, hermes, antigravity, copilot, kiro, windsurf, claude, opencode";
const AGENT_ID_ALIASES = { codex: "agents", "openai-codex": "agents", agy: "antigravity", "claude-code": "claude", claude_code: "claude" };
const CLI_BIN_PATH = fileURLToPath(new URL("../../../bin/plexer.js", import.meta.url));
const VIEWER_DIR = fileURLToPath(new URL("../../viewer/", import.meta.url));

function parseAndNormalizeAgentIds(rawAgents, validIds) {
    if (!Array.isArray(rawAgents) || rawAgents.length === 0) return { ids: null, unknown: [] };
    const allowed = validIds ? new Set(validIds) : null, ids = [], unknown = [];
    for (const tok of rawAgents.flatMap((x) => String(x ?? "").split(/[\s,]+/)).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        const canonical = AGENT_ID_ALIASES[tok] || tok;
        if (allowed && !allowed.has(canonical)) { if (!unknown.includes(tok)) unknown.push(tok); }
        else if (!ids.includes(canonical)) ids.push(canonical);
    }
    return { ids, unknown };
}

async function warnUnsupportedExtensions(exts, ctx) {
    if (!exts?.length) return;
    const { unsupportedExtensions, supportedExtensions } = await import("../../graph/source-files.js");
    const bad = unsupportedExtensions(exts);
    if (bad.length === 0) return;
    for (const e of bad) ctx.errLine(`⚠ -e "${e.trim().startsWith(".") ? e.trim() : `.${e.trim()}`}": no parser registered for this extension — ignoring it.`);
    ctx.errLine(`  supported: ${supportedExtensions().join(" ")}`);
}

function parseBuildConfigOptions(opts, ctx) {
    const buildConfigPatch = {};
    if (opts.includeDir?.length) {
        buildConfigPatch.includeDirs = opts.includeDir.map((rawName) => {
            const norm = normalizePathPrefix(rawName);
            if (!norm || norm === "." || isAbsolute(rawName) || rawName.startsWith("/") || norm.split("/").some((seg) => seg === ".." || seg.startsWith("."))) {
                ctx.errLine(rawName.startsWith(".") ? `✗ --include-dir "${rawName}": dot-directories are never overridable` : `✗ --include-dir "${rawName}": expected a clean repo-relative directory name or prefix`);
                ctx.exit(1);
            }
            return norm;
        });
    }
    let onlyDirs;
    if (opts.onlyDir?.length) {
        onlyDirs = opts.onlyDir.map((p) => normalizePathPrefix(p)).filter(Boolean);
        if (onlyDirs.length === 0) { ctx.errLine("✗ --only-dir: expected a non-empty repo-relative path"); ctx.exit(1); }
    }
    const followSubmodulesWasExplicit = ctx.explicitOpts.has("followSubmodules");
    const followNestedReposWasExplicit = ctx.explicitOpts.has("followNestedRepos");
    if (followSubmodulesWasExplicit && typeof opts.followSubmodules === "boolean") buildConfigPatch.followSubmodules = opts.followSubmodules;
    if (followNestedReposWasExplicit && typeof opts.followNestedRepos === "boolean") buildConfigPatch.followNestedRepos = opts.followNestedRepos;
    return { buildConfigPatch, onlyDirs, followSubmodulesWasExplicit, followNestedReposWasExplicit };
}

async function runOptionalSemanticIndex(opts, buildRoot, g, ctx) {
    if (!opts.semantic || g.semantic) return g.semantic ?? null;
    let builder = null;
    try { const askMod = await import("../../ask/ask.js"); builder = askMod?.buildAskEmbeddings || askMod?.buildAskEmbeddingsSync || null; } catch { /* optional */ }
    if (typeof builder !== "function") return null;
    try { return await builder(buildRoot, { contextDir: g.contextDir, semanticModel: opts.semanticModel, semanticEndpoint: opts.semanticEndpoint }); }
    catch (err) { ctx.errLine(`✗ semantic indexing failed: ${err instanceof Error ? err.message : String(err)}`); ctx.exit(1); return null; }
}

export async function executeBuildCommand(ctx, dir, opts) {
    if (opts.gitignore === false) process.env.PLEXER_NO_GITIGNORE = "1";
    if (opts.ignore === false) process.env.PLEXER_NO_IGNORE = "1";
    await warnUnsupportedExtensions(opts.extensions, ctx);
    const { buildConfigPatch, onlyDirs, followSubmodulesWasExplicit, followNestedReposWasExplicit } = parseBuildConfigOptions(opts, ctx);
    const buildRoot = resolve(ctx.cwd, dir || "."), buildGlobalDir = ctx.getGlobalDir();
    if (Object.keys(buildConfigPatch).length > 0) (await import("../../util/state.js")).patchBuildConfig(buildRoot, buildConfigPatch, buildGlobalDir);
    if ((await import("../../workspace/workspace.js")).isWorkspaceBuildRoot(buildRoot, buildGlobalDir)) {
        const { runWorkspaceBuild } = await import("../../workspace/workspace-cli.js");
        return ctx.runExternal(() => runWorkspaceBuild(buildRoot, {
            extensions: opts.extensions, reuse: opts.reuse, exportWiring: Boolean(opts.exportWiring),
            childConfig: ctx.cliConfig(), override: buildGlobalDir, includeDirs: opts.includeDir,
            followSubmodules: followSubmodulesWasExplicit ? opts.followSubmodules : undefined,
            followNestedRepos: followNestedReposWasExplicit ? opts.followNestedRepos : undefined,
        }));
    }
    const { buildGraph } = await import("../../graph/build.js");
    const g = await buildGraph(buildRoot, {
        contextDir: buildGlobalDir, extensions: opts.extensions, reuse: opts.reuse, onlyDirs,
        cards: Boolean(opts.cards), exportWiring: Boolean(opts.exportWiring),
        ...(opts.semantic ? { semantic: true } : {}), ...(opts.semanticModel ? { semanticModel: opts.semanticModel } : {}), ...(opts.semanticEndpoint ? { semanticEndpoint: opts.semanticEndpoint } : {}),
        onProgress: ({ index, total, file }) => ctx.writeErr(`\rparsing ${index + 1}/${total}: ${file.slice(0, 50).padEnd(50)}`),
    });
    const semanticSummary = await runOptionalSemanticIndex(opts, buildRoot, g, ctx);
    const fmt = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
    ctx.writeErr("\n");
    ctx.outLine(`✓ wiring: ${g.nodes} nodes (${fmt(g.byKind)}), ${g.edges} edges, ${g.cards} cards [${g.languages.join(", ")}]`);
    ctx.outLine(`  parsed: ${g.parsed} of ${g.files} files (${g.reused} replayed from cache)`);
    if (semanticSummary && typeof semanticSummary === "object") {
        ctx.outLine(`  semantic: ${semanticSummary.embedded ?? semanticSummary.vectors ?? semanticSummary.count ?? 0} vector(s) (${semanticSummary.model || opts.semanticModel || "default"})`);
    }
    if (g.seededFrom) ctx.outLine(`  seeded: copied a starting graph from ${g.seededFrom} (git worktree)`);
    ctx.outLine(`  → ${g.contextDir}`);
    for (const e of g.errors) ctx.errLine(`✗ ${e}`);
    const rel = relative(ctx.cwd, g.contextDir) || "plexer";
    ctx.outLine(process.env.PLEXER_NO_GITIGNORE
        ? `  ${rel}/ is a local cache — add it to your gitignore if you want it untracked.`
        : `  ${rel}/ is git-ignored (added automatically) — a local cache; teammates run \`plexer build\` to get their own.`);
}

export async function executeCheckCommand(ctx, dirArg, opts) {
    await warnUnsupportedExtensions(opts.extensions, ctx);
    const dir = ctx.queryRoot(dirArg), checkGlobalDir = ctx.getGlobalDir();
    if ((await import("../../context/workspace-path.js")).readWorkspaceMeta(dir, checkGlobalDir)) {
        const { runWorkspaceCheck } = await import("../../workspace/workspace-cli.js");
        return ctx.runExternal(() => runWorkspaceCheck(dir, checkGlobalDir, { json: opts.json, extensions: opts.extensions }));
    }
    const { checkGraph, formatGraphCheckReport } = await import("../../graph/check.js");
    const g = await checkGraph(dir, { extensions: opts.extensions, contextDir: checkGlobalDir, probeDrift: ctx.io.probeDrift });
    ctx.outLine(opts.json ? JSON.stringify({ graph: g.missing ? null : g }, null, 2)
        : (g.missing ? "plexer check: NO GRAPH\n\nNo plexer/ graph found. Run `plexer build` first." : formatGraphCheckReport(g)));
    if (g.missing || !g.ok) ctx.exit(1);
}

class BatchExitSignal extends Error {
    constructor(code = 0) { super(`batch subcommand exit ${code}`); this.code = code; }
}

async function runBatchSubcommandCaptured(ctx, subArgv, extraIo = {}) {
    let stdout = "", stderr = "", exitCode = 0;
    const toStr = (chunk, enc) => (Buffer.isBuffer(chunk) ? chunk.toString(typeof enc === "string" ? enc : "utf8") : String(chunk ?? ""));
    try {
        await ctx.runCliFn(["node", "plexer", ...subArgv], {
            isCaptured: true, cwd: ctx.cwd, sessionId: ctx.getSessionId(), sessionCache: ctx.io.sessionCache,
            antigravityPipeCap: ctx.io.antigravityPipeCap,
            probeDrift: ctx.io.probeDrift,
            speculativeOracle: ctx.io.speculativeOracle,
            lspPool: ctx.io.lspPool,
            workingCapsule: ctx.io.workingCapsule,
            getEditGen: ctx.io.getEditGen,
            cacheGet: ctx.io.cacheGet,
            cacheSet: ctx.io.cacheSet,
            skipIgnoredScan: Boolean(extraIo.skipIgnoredScan), skipPeelScopes: Boolean(extraIo.skipPeelScopes),
            writeOut: (c, e) => { stdout += toStr(c, e); }, writeErr: (c, e) => { stderr += toStr(c, e); },
            exit: (code = 0) => { throw new BatchExitSignal(Number(code) || 0); },
        });
    } catch (err) {
        if (err instanceof BatchExitSignal) exitCode = err.code;
        else { exitCode = 1; stderr += `${err instanceof Error ? err.message : String(err)}\n`; }
    }
    return { stdout, stderr, exitCode };
}

const GREP_BOOL_SPECS = [
    ["fixed", "-F", "--fixed"], ["ignoreCase", "-i", "--ignore-case"], ["wordRegexp", "-w", "--word-regexp"],
    ["filesWithMatches", "-l", "--files-with-matches"], ["count", "-c", "--count"], ["full", "--full", "--raw"],
];
const GREP_VAL_SPECS = [
    ["context", "-C", "--context"], ["beforeContext", "-B", "--before-context"], ["afterContext", "-A", "--after-context"],
    ["maxCount", "-m", "--max-count"], ["maxLines", "--max-lines"], ["maxBytes", "--max-bytes"],
    ["in", "--in"], ["ext", "--ext"], ["dir", "--dir"], ["session", "--session"],
];
const BATCH_GREP_BOOL_FLAGS = { "--source": ["source", true], "--no-source": ["source", false], "--no-refresh": ["noRefresh", true], "--refresh": ["forceRefresh", true] };
const COMBINED_GREP_SHORT_FLAGS = {};
for (const [key, ...flags] of GREP_BOOL_SPECS) {
    for (const fl of flags) {
        BATCH_GREP_BOOL_FLAGS[fl] = [key, true];
        if (fl.length === 2 && fl[0] === "-") COMBINED_GREP_SHORT_FLAGS[fl[1]] = key;
    }
}
const BATCH_GREP_VAL_FLAGS = new Map(GREP_VAL_SPECS.flatMap(([k, ...fls]) => fls.map((f) => [f, k])));
const BATCH_MUTATING_SUBCOMMANDS = new Set(["patch", "edit", "rename", "move", "refactor"]);
const BATCH_NO_REFRESH_SUPPORTED = new Set(["read", "view", "ask", "callers", "callees", "impact", "skeleton", "grep", "map", "trace", "blast", "dossier", "status", "patch", "rename", "move", "pack", "refactor", "test", "diff"]);

function parseBatchCoalescibleGrep(argv) {
    if (!Array.isArray(argv) || argv[0] !== "grep") return null;
    const st = {
        fixed: false, ignoreCase: false, wordRegexp: false, filesWithMatches: false, count: false,
        context: null, beforeContext: null, afterContext: null, maxCount: null, maxLines: null, maxBytes: null,
        source: null, full: false, noRefresh: false, forceRefresh: false, dir: null, session: null,
        inScopes: [], exts: [], positionals: [],
    };
    for (let i = 1; i < argv.length;) {
        const tok = String(argv[i] ?? "");
        if (!tok) { i++; continue; }
        if (tok === "--") return null;
        if (BATCH_GREP_BOOL_FLAGS[tok]) { const [k, v] = BATCH_GREP_BOOL_FLAGS[tok]; st[k] = v; i++; continue; }
        if (/^-[iFwlc]{2,}$/.test(tok)) { for (let k = 1; k < tok.length; k++) st[COMBINED_GREP_SHORT_FLAGS[tok[k]]] = true; i++; continue; }
        const eq = tok.indexOf("="), valKey = BATCH_GREP_VAL_FLAGS.get(eq > 0 ? tok.slice(0, eq) : tok);
        if (valKey) {
            const val = eq > 0 ? tok.slice(eq + 1) : (i + 1 < argv.length ? String(argv[i + 1]) : null);
            if (val === null) return null;
            if (valKey === "in" || valKey === "ext") st[valKey === "in" ? "inScopes" : "exts"].push(...val.split(",").map((s) => s.trim()).filter(Boolean));
            else st[valKey] = val;
            i = eq > 0 ? i + 1 : i + 2; continue;
        }
        if (tok.startsWith("-")) return null;
        st.positionals.push(tok); i++;
    }
    if (st.positionals.length !== 1 || st.positionals[0].startsWith("-")) return null;
    const inScopes = [...new Set(st.inScopes)].sort(), exts = [...new Set(st.exts)].sort();
    const { noRefresh: _nr, forceRefresh: _fr, positionals: _p, ...keyObj } = st;
    return { ...st, key: JSON.stringify({ ...keyObj, inScopes, exts }), inScopes, exts, pattern: st.positionals[0] };
}

function buildSingleBatchQueueItem(raw, firstIdx, parentSessionId, parentDir, skipAutoNoRefresh = false) {
    const subArgv = [];
    if (parentSessionId && !raw.some((a) => a === "--session" || a.startsWith("--session="))) subArgv.push("--session", parentSessionId);
    if (parentDir && !raw.some((a) => a === "--dir" || a.startsWith("--dir="))) subArgv.push("--dir", parentDir);
    subArgv.push(...raw);
    if (firstIdx > 0 && !skipAutoNoRefresh && BATCH_NO_REFRESH_SUPPORTED.has(raw[0]) && !subArgv.includes("--no-refresh") && !subArgv.includes("--refresh")) {
        const ddIdx = subArgv.indexOf("--");
        if (ddIdx >= 0) subArgv.splice(ddIdx, 0, "--no-refresh"); else subArgv.push("--no-refresh");
    }
    return { subArgv, cmd: raw[0], isMutating: BATCH_MUTATING_SUBCOMMANDS.has(raw[0]), skipPeelScopes: false };
}

function buildCoalescedGrepQueueItem(e, parentSessionId, parentDir) {
    const subArgv = ["grep"];
    if (e.session || parentSessionId) subArgv.push("--session", e.session || parentSessionId);
    if (e.dir || parentDir) subArgv.push("--dir", e.dir || parentDir);
    for (const [k, fl] of GREP_BOOL_SPECS) if (e[k]) subArgv.push(fl);
    for (const [k, fl] of GREP_VAL_SPECS) if (k !== "in" && k !== "ext" && k !== "dir" && k !== "session" && e[k] !== null) subArgv.push(fl, String(e[k]));
    if (e.source === true) subArgv.push("--source"); else if (e.source === false) subArgv.push("--no-source");
    for (const sc of e.inScopes) subArgv.push("--in", sc);
    for (const ex of e.exts) subArgv.push("--ext", ex);
    if (e.noRefresh || (e.firstIdx > 0 && !e.afterMutation && !e.forceRefresh)) subArgv.push("--no-refresh");
    else if (e.forceRefresh) subArgv.push("--refresh");
    subArgv.push("--", ...e.patterns);
    return { subArgv, cmd: "grep", isMutating: false, skipPeelScopes: true };
}

function buildCoalescedBatchQueue(commands, parentSessionId, parentDir) {
    const groupsByKey = new Map(), entries = [];
    let seenMutation = false;
    for (let i = 0; i < commands.length; i++) {
        if (BATCH_MUTATING_SUBCOMMANDS.has(commands[i]?.[0])) {
            groupsByKey.clear();
            entries.push({ firstIdx: i, argv: [...commands[i]], afterMutation: seenMutation });
            seenMutation = true; continue;
        }
        const parsed = parseBatchCoalescibleGrep(commands[i]);
        if (!parsed) { entries.push({ firstIdx: i, argv: [...commands[i]], afterMutation: seenMutation }); continue; }
        const existing = groupsByKey.get(parsed.key);
        if (existing) {
            existing.patterns.push(parsed.pattern);
            if (parsed.forceRefresh) existing.forceRefresh = true;
            if (!parsed.noRefresh) existing.noRefresh = false;
        } else {
            const group = { ...parsed, firstIdx: i, patterns: [parsed.pattern], isGroup: true, afterMutation: seenMutation };
            groupsByKey.set(parsed.key, group);
            entries.push(group);
        }
    }
    return entries.map((e) => (!e.isGroup || e.patterns.length < 2)
        ? buildSingleBatchQueueItem(e.isGroup ? commands[e.firstIdx] : e.argv, e.firstIdx, parentSessionId, parentDir, e.afterMutation)
        : buildCoalescedGrepQueueItem(e, parentSessionId, parentDir));
}

export async function executeBatchAction(ctx, payloadArgs, opts = {}) {
    const { decodeBatchPayload, poolBatchOutputs, BATCH_MAX_BYTES } = await import("../batch.js");
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? BATCH_MAX_BYTES;
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    let stdinText = ctx.io.stdinText ?? "";
    const hasFlagOps = ["read", "view", "grep", "skeleton", "callers", "ask", "blast"].some((k) => opts[k]?.length);
    if ((opts.stdin || (!payloadArgs?.length && !hasFlagOps && !process.stdin.isTTY)) && !stdinText) {
        try { stdinText = readFileSync(0, "utf8"); } catch { stdinText = ""; }
    }
    const { isDagBatchPayload, parseDagSteps, executeDagBatch } = await import("../dag-batch.js");
    if (!hasFlagOps && isDagBatchPayload(payloadArgs, { stdinText })) {
        let steps;
        try { steps = parseDagSteps(payloadArgs, { stdinText }); }
        catch (err) { ctx.errLine(`✗ batch dag: ${err instanceof Error ? err.message : String(err)}`); ctx.exit(1); return; }
        let mutated = false, ranCount = 0;
        const parentSessionId = ctx.getSessionId(), parentDir = ctx.getGlobalDir();
        const dagRes = await executeDagBatch(steps, async (stepArgv) => {
            const sub = stepArgv[0];
            const subArgv = [...stepArgv];
            if (parentSessionId && !subArgv.includes("--session")) subArgv.push("--session", parentSessionId);
            if (parentDir && !subArgv.includes("--dir")) subArgv.push("--dir", parentDir);
            if (ranCount > 0 && !mutated && BATCH_NO_REFRESH_SUPPORTED.has(sub) && !subArgv.includes("--no-refresh") && !subArgv.includes("--refresh")) {
                subArgv.push("--no-refresh");
            }
            const res = await runBatchSubcommandCaptured(ctx, subArgv, { skipIgnoredScan: ranCount > 0 && !mutated });
            ranCount++;
            if (BATCH_MUTATING_SUBCOMMANDS.has(sub) && res.exitCode === 0 && !subArgv.includes("--dry-run")) mutated = true;
            return res;
        }, { maxBytes });
        if (opts.json) {
            ctx.outLine(JSON.stringify({ ok: dagRes.ok, summary: dagRes.summary, ran: dagRes.ran, skipped: dagRes.skipped, failed: dagRes.failed, steps: dagRes.steps }, null, 2));
        } else {
            if (dagRes.output) ctx.writeOut(dagRes.output.endsWith("\n") ? dagRes.output : `${dagRes.output}\n`);
            if (dagRes.stderr) ctx.errLine(dagRes.stderr);
        }
        if (!dagRes.ok) ctx.exit(1);
        return;
    }
    const rawCommands = decodeBatchPayload(payloadArgs, { ...opts, stdinText });
    const commands = maxLines === undefined ? rawCommands : rawCommands.map((argv) => {
        if ((argv?.[0] === "read" || argv?.[0] === "view") && !argv.includes("--limit") && !argv.includes("-n")) {
            return [...argv, "--limit", String(maxLines)];
        }
        return argv;
    });
    if (commands.length === 0) {
        ctx.errLine("✗ batch: no valid commands supplied (pass inline 'cmd1 ;; cmd2', --stdin, newlines, repeated op flags, or JSON array)");
        ctx.exit(1); return;
    }
    const queue = buildCoalescedBatchQueue(commands, ctx.getSessionId(), ctx.getGlobalDir());
    const blocks = [], errors = [], jsonResults = [];
    let anySuccess = false, mutated = false;
    for (const item of queue) {
        const res = await runBatchSubcommandCaptured(ctx, item.subArgv, { skipIgnoredScan: blocks.length > 0 && !mutated, skipPeelScopes: item.skipPeelScopes });
        if (item.isMutating && res.exitCode === 0 && !item.subArgv.includes("--dry-run")) mutated = true;
        if (opts.json) jsonResults.push({ cmd: item.cmd, argv: item.subArgv, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr });
        if (res.stdout.trim()) blocks.push(res.stdout.trimEnd());
        if (res.stderr.trim()) errors.push(res.stderr.trimEnd());
        if (res.exitCode === 0) anySuccess = true;
    }
    if (opts.json) { ctx.outLine(JSON.stringify({ results: jsonResults }, null, 2)); if (!anySuccess) ctx.exit(1); return; }
    if (errors.length > 0) ctx.writeErr(`${errors.join("\n")}\n`);
    const pooled = poolBatchOutputs(blocks, maxBytes);
    if (pooled) ctx.writeOut(pooled);
    if (!anySuccess) ctx.exit(1);
}

export async function executeHealthAction(ctx, restArgs, opts) {
    const repoRoot = resolve(ctx.cwd, ctx.queryRoot(undefined));
    const { runHealthCli } = await import("../../health/cli.js");
    const code = await runHealthCli(restArgs, {
        repoRoot, contextDir: ctx.getGlobalDir(), cwd: ctx.cwd,
        stdout: { write: (s) => ctx.writeOut(s) }, stderr: { write: (s) => ctx.writeErr(s) }, json: Boolean(opts.json),
        speculativeOracle: ctx.io?.speculativeOracle ?? null,
        editGen: typeof ctx.io?.getEditGen === "function" ? ctx.io.getEditGen(repoRoot) : undefined,
    });
    if (typeof code === "number" && code !== 0) ctx.exit(code);
}

export async function executeVizAction(ctx, dirArg, opts) {
    let tabs;
    if (opts.tabs !== undefined) {
        tabs = [...new Set(opts.tabs.split(",").map((t) => (t.trim() === "modules" ? "files" : t.trim())).filter(Boolean))];
        const bad = tabs.filter((t) => !VIZ_TABS.includes(t));
        if (bad.length > 0 || tabs.length === 0) {
            ctx.errLine(`✗ --tabs takes a comma-separated subset of ${VIZ_TABS.join(", ")}${bad.length ? ` — got "${bad.join('", "')}"` : ""}`);
            ctx.exit(1);
        }
    }
    const root = resolve(ctx.cwd, ctx.queryRoot(dirArg)), contextDir = contextDirFor(root, ctx.getGlobalDir());
    if (!existsSync(contextDir)) { ctx.errLine(`✗ no context graph at ${contextDir} — run \`plexer build\` first`); ctx.exit(1); }
    if (opts.export) {
        const { exportViz } = await import("../../viz/export.js");
        const out = exportViz({ rootDir: root, contextDir, viewerDir: VIEWER_DIR, outDir: resolve(ctx.cwd, opts.export), repoName: root.split(/[\\/]/).pop(), subtitle: opts.title, tabs });
        const parts = [...(out.contextNodes > 0 ? [`${out.contextNodes} areas`] : []), ...(out.codeNodes > 0 || (out.contextNodes === 0 && !out.hasTreemap) ? [`${out.codeNodes} code nodes`] : []), ...(out.hasTreemap ? ["treemap"] : [])];
        return ctx.outLine(`plexer viz → ${out.file} (${Math.round(out.bytes / 1024)} kB, ${parts.join(", ")})`);
    }
    const rawPort = String(opts.port ?? "4400").trim(), portNum = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) { ctx.errLine(`✗ invalid --port "${rawPort}" (expected integer 1–65535)`); ctx.exit(1); }
    const { sqliteHasGraph } = await import("../../storage/sqlite-store.js");
    if (!sqliteHasGraph(contextDir) && !existsSync(join(contextDir, ".graph"))) {
        ctx.errLine(`! no codebase graph found at ${join(contextDir, ".cache", "index.sqlite")} — run \`plexer build\` to populate Files/Symbols`);
    }
    const { startVizServer } = await import("../../viz/serve.js");
    const srv = await startVizServer({ root, contextDir, viewerDir: VIEWER_DIR, port: portNum, repoName: root.split(/[\\/]/).pop() });
    ctx.outLine(`plexer viz → ${srv.url}  (ctrl-c to stop)`);
    const stopViz = () => srv.close().finally(() => ctx.exit(0));
    process.once("SIGINT", stopViz); process.once("SIGTERM", stopViz);
    if (opts.open && !process.env.CI && !(process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) {
        const { spawn } = await import("node:child_process");
        const isWin = process.platform === "win32";
        const child = spawn(process.platform === "darwin" ? "open" : isWin ? "rundll32" : "xdg-open", isWin ? ["url.dll,FileProtocolHandler", srv.url] : [srv.url], { stdio: "ignore", detached: true });
        child.on("error", () => {}); child.unref();
    }
}

export async function executeMcpAction(ctx, dirArg, opts) {
    (await import("../../mcp/server.js")).startMcpServer(ctx.queryRoot(dirArg), ctx.getGlobalDir(), ctx.currentVersion, { codeMode: !opts.legacyTools, legacyTools: Boolean(opts.legacyTools) });
}

async function resolveValidatedAgentIds(ctx, rawAgents) {
    if (!Array.isArray(rawAgents) || rawAgents.length === 0) return null;
    const { allHostIds } = await import("../../hosts/registry.js");
    const { ids, unknown } = parseAndNormalizeAgentIds(rawAgents, allHostIds());
    if (unknown.length > 0) { ctx.errLine(`✗ unknown agent(s): ${unknown.join(", ")} (known: ${KNOWN_AGENT_LIST})`); ctx.exit(1); }
    return ids;
}

export async function runGlobalOnlyInit(ctx, home, opts, explicitMcp) {
    const { globalSetupTargets, runGlobalSetup } = await import("../../hosts/setup.js");
    const setupOpts = { home, agents: await resolveValidatedAgentIds(ctx, opts.agents), bin: opts.bin, skills: opts.skills, hooks: opts.hooks, mcp: explicitMcp };
    if (opts.dryRun) { for (const w of globalSetupTargets(setupOpts)) ctx.outLine(`${w.hostId}: ${w.path} (${w.what})`); return; }
    const res = runGlobalSetup(setupOpts);
    for (const item of [...res.bin, ...res.skills, ...res.hooks, ...res.mcp]) ctx.outLine(`${item.action}: ${item.path}`);
    ctx.errLine("✓ global plexer binary, skill links, and hooks wired");
}

export async function executeInitCommand(ctx, dir, opts) {
    if (opts.listAgents) { for (const id of (await import("../../hosts/registry.js")).allHostIds()) ctx.outLine(id); return; }
    const allowGlobal = opts.global !== false, explicitMcp = ctx.explicitOpts.has("mcp") ? opts.mcp : undefined, home = homedir();
    if (ctx.explicitOpts.has("global") && opts.global === true) return runGlobalOnlyInit(ctx, home, opts, explicitMcp);
    const [{ planInit, selectedWrites }, { globalSetupTargets, runGlobalSetup }] = await Promise.all([import("../../hosts/plan.js"), import("../../hosts/setup.js")]);
    const repo = resolve(ctx.cwd, dir || "."), plan = planInit(repo, { home });
    const ids = (await resolveValidatedAgentIds(ctx, opts.agents)) ?? (opts.allAgents ? plan.map((p) => p.id) : plan.filter((p) => p.detected).map((p) => p.id));
    const gOpts = { home, agents: ids, bin: opts.bin, skills: opts.skills, hooks: opts.hooks, mcp: explicitMcp };
    if (opts.dryRun) {
        const seen = new Set();
        const items = [...(allowGlobal && ids.length > 0 ? globalSetupTargets(gOpts) : []), ...selectedWrites(plan, ids, { global: allowGlobal, mcp: explicitMcp, hooks: opts.hooks, skills: opts.skills })];
        for (const w of items) if (!seen.has(w.path)) { seen.add(w.path); ctx.outLine(`${w.hostId}: ${w.path} (${w.what})`); }
        return;
    }
    if (ids.length === 0) return ctx.errLine("· no agents selected — nothing written");
    if (allowGlobal) runGlobalSetup(gOpts);
    const [{ isWorkspaceBuildRoot }, { discoverWorkspaceChildren }, { buildGraphIfMissing, runInit }, { statuslineWanted }, { runHostsInit }, { runRetract }] = await Promise.all([
        import("../../workspace/workspace.js"), import("../../graph/scope-discovery.js"), import("../../claude/init.js"),
        import("../../claude/settings-merge.js"), import("../../hosts/init.js"), import("../../hosts/retract.js"),
    ]);
    const targets = [repo, ...(isWorkspaceBuildRoot(repo, ctx.getGlobalDir()) ? discoverWorkspaceChildren(repo).map((c) => join(repo, c)) : [])];
    const wantClaude = ids.includes("claude"), others = ids.filter((id) => id !== "claude");
    for (const target of targets) {
        runRetract(target, { home, apply: true, global: false, cache: false, exclude: ids });
        if (wantClaude) runInit(target, { build: opts.build, cliPath: CLI_BIN_PATH, statusline: statuslineWanted({ statusline: opts.statusline }), mcp: explicitMcp, hooks: opts.hooks, global: false, home });
        if (others.length > 0) runHostsInit(target, { agents: others, home, mcp: explicitMcp, hooks: opts.hooks, skills: opts.skills, global: false });
        if (!wantClaude) buildGraphIfMissing(target, { build: opts.build, cliPath: CLI_BIN_PATH });
    }
    ctx.errLine(`✓ wired ${ids.join(", ")} in ${repo}`);
}

export async function executeRetractCommand(ctx, dir, opts) {
    const { planRetract, runRetract, changed } = await import("../../hosts/retract.js");
    const repo = resolve(ctx.cwd, dir || "."), common = { home: homedir(), global: opts.global, cache: !opts.keepCache };
    const dryRun = !opts.yes || opts.dryRun;
    const entries = changed(dryRun ? planRetract(repo, common) : runRetract(repo, { ...common, apply: true }));
    if (opts.json) return ctx.outLine(JSON.stringify({ dryRun, entries }, null, 2));
    for (const r of entries) ctx.errLine(`${dryRun ? "would remove" : "removed"}: ${r.path} (${r.what})`);
    ctx.errLine(dryRun ? "\nDry run — nothing was touched. Re-run with -y to remove." : "\n✓ plexer wiring removed.");
}

export async function executeExecAction(ctx, cmdArgs, opts) {
    const { runExecCommand } = await import("../../exec/run.js");
    const passthrough = ["--cwd", ctx.cwd, ...(opts.raw ? ["--raw"] : []), ...(opts.cache === false ? ["--no-cache"] : [])];
    for (const [k, f] of [["maxBytes", "--max-bytes"], ["sh", "--sh"], ["b64", "--b64"]]) if (opts[k]) passthrough.push(f, String(opts[k]));
    if (cmdArgs?.length) passthrough.push("--", ...cmdArgs);
    const cacheIo = (ctx.io.cacheGet || ctx.io.cacheSet)
        ? { ...(ctx.io.cacheGet ? { cacheGet: ctx.io.cacheGet } : {}), ...(ctx.io.cacheSet ? { cacheSet: ctx.io.cacheSet } : {}) }
        : (process.env.PLEXER_NO_DAEMON === "1" || ctx.globalOpts?.daemon === false ? {} : (await import("../../util/socket-path.js")).createExecDaemonCacheClient((cwd) => nearestPlexerRoot(cwd)?.root));
    const res = await runExecCommand(passthrough, { ...cacheIo, out: (s) => ctx.writeOut(s), err: (s) => ctx.writeErr(s) });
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
        if (!key || value === undefined) { ctx.errLine("Usage: plexer config set <key> <value> [--global]"); ctx.exit(1); }
        const r = mod.setMiddlewareConfigValue(key, value, cfgOpts);
        return ctx.outLine(opts.json ? JSON.stringify(r, null, 2) : `Set ${r.key}=${r.value} (${r.path})`);
    }
    const cfg = mod.loadMiddlewareConfig(repoRoot, { overrideDir: ctx.getGlobalDir() });
    if (key && action === "get" && !(key in cfg)) { ctx.errLine(`Unknown config key: ${key}`); ctx.exit(1); }
    const lookupKey = key && action === "get" ? key : (action !== "get" && action in cfg ? action : null);
    if (lookupKey) return ctx.outLine(opts.json ? JSON.stringify({ [lookupKey]: cfg[lookupKey] }) : String(cfg[lookupKey]));
    if (opts.json) return ctx.outLine(JSON.stringify(cfg, null, 2));
    for (const [k, v] of Object.entries(cfg)) ctx.outLine(`${k}=${v}`);
}
