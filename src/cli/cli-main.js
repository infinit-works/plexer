/**
 * Unified zero-dependency CLI entrypoint (`src/cli/cli-main.js`).
 */
import { homedir } from "node:os";
import { parseCliArgv } from "./argv.js";
import { createCliContext, getCliVersion } from "./commands/context.js";

const COMMAND_HANDLERS = {
    version: async (ctx) => ctx.outLine(`plexer ${ctx.currentVersion}`),
    read: async (ctx, p, o, parsed) => (await import("./commands/read.js")).executeReadOrViewAction(ctx, p, o, parsed.invokedName === "view"),
    skeleton: async (ctx, p, o) => (await import("./commands/read.js")).executeSkeletonAction(ctx, p, o),
    ask: async (ctx, p, o) => (await import("./commands/read.js")).executeAskAction(ctx, p, o),
    grep: async (ctx, p, o) => (await import("./commands/search.js")).executeGrepAction(ctx, p, o),
    map: async (ctx, p, o) => (await import("./commands/search.js")).executeMapAction(ctx, p[0], o),
    dossier: async (ctx, p, o) => (await import("./commands/search.js")).executeDossierAction(ctx, p[0], o),
    status: async (ctx, p, o) => (await import("./commands/search.js")).executeStatusAction(ctx, p[0], o),
    callers: async (ctx, p, o) => (await import("./commands/callers.js")).runCallersAction(ctx, p, o),
    trace: async (ctx, p, o) => (await import("./commands/verify.js")).executeTraceAction(ctx, p[0], o),
    blast: async (ctx, p, o) => (await import("./commands/callers.js")).executeBlastAction(ctx, p, o),
    diff: async (ctx, p, o) => (await import("./commands/verify.js")).executeDiffAction(ctx, p[0], o),
    test: async (ctx, p, o) => (await import("./commands/verify.js")).executeTestAction(ctx, p, o),
    explore: async (ctx, p, o) => (await import("./commands/verify.js")).executeExploreAction(ctx, p, o),
    pack: async (ctx, p, o) => (await import("./commands/verify.js")).executePackAction(ctx, p, o),
    diag: async (ctx, p, o) => (await import("./commands/verify.js")).executeDiagAction(ctx, p[0], o),
    patch: async (ctx, p, o) => (await import("./commands/edit.js")).executePatchAction(ctx, p[0], o),
    rename: async (ctx, p, o) => (await import("./commands/edit.js")).executeRenameAction(ctx, p[0], p[1], o),
    move: async (ctx, p, o) => (await import("./commands/edit.js")).executeMoveAction(ctx, p[0], p[1], o),
    refactor: async (ctx, p, o) => (await import("./commands/edit.js")).executeRefactorAction(ctx, p[0], p[1], p[2], o),
    batch: async (ctx, p, o, parsed) => (await import("./commands/admin.js")).executeBatchAction(ctx, p, o, parsed.invokedName === "_batch"),
    health: async (ctx, _p, o, parsed) => (await import("./commands/admin.js")).executeHealthAction(ctx, parsed.restArgs, o),
    build: async (ctx, p, o) => (await import("./commands/admin.js")).executeBuildCommand(ctx, p[0], o),
    check: async (ctx, p, o) => (await import("./commands/admin.js")).executeCheckCommand(ctx, p[0], o),
    viz: async (ctx, p, o) => (await import("./commands/admin.js")).executeVizAction(ctx, p[0], o),
    mcp: async (ctx, p, o) => (await import("./commands/admin.js")).executeMcpAction(ctx, p[0], o),
    init: async (ctx, p, o) => (await import("./commands/admin.js")).executeInitCommand(ctx, p[0], o),
    setup: async (ctx, _p, o) => (await import("./commands/admin.js")).runGlobalOnlyInit(ctx, homedir(), o, ctx.explicitOpts.has("mcp") ? o.mcp : undefined),
    uninstall: async (ctx, p, o) => (await import("./commands/admin.js")).executeRetractCommand(ctx, p[0], o),
    exec: async (ctx, p, o) => (await import("./commands/admin.js")).executeExecAction(ctx, p, o),
    config: async (ctx, p, o) => (await import("./commands/admin.js")).executeConfigAction(ctx, p[0], p[1], p[2], o),
    learn: async (ctx, p, o) => (await import("./commands/admin.js")).executeLearnAction(ctx, p, o),
};

export async function runCli(argv = process.argv, ioCtx = null) {
    const currentVersion = getCliVersion();
    const parsed = parseCliArgv(argv, { cwd: ioCtx?.cwd || process.cwd(), version: currentVersion });
    const ctx = createCliContext(
        parsed.globalOpts ?? { dir: undefined, session: undefined, daemon: true },
        currentVersion, ioCtx, parsed.explicitOpts ?? new Set(), runCli,
    );
    ctx.invokedName = parsed.invokedName ?? parsed.command ?? null;

    if (parsed.type === "version") return ctx.outLine(currentVersion);
    if (parsed.type === "help") return ctx.writeOut(parsed.text);
    if (parsed.type === "error") { ctx.errLine(parsed.message); ctx.exit(parsed.code ?? 1); return; }
    try {
        await COMMAND_HANDLERS[parsed.command]?.(ctx, parsed.positionals, parsed.opts, parsed);
    } catch (err) {
        if (err && typeof err === "object" && Number.isInteger(err.exitCode)) {
            if (parsed.opts?.json) ctx.outLine(JSON.stringify(err.cliJson ?? { error: err.message }, null, 2));
            else if (err.message) ctx.errLine(err.message);
            ctx.exit(err.exitCode);
            return;
        }
        throw err;
    }
}
