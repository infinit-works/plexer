import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packageRootDir } from "./claude-paths.js";
import { dirExists, writeFileAtomic } from "./fs.js";

export const BIN_LAUNCH = { command: "plexer", args: ["mcp"] };
export const MCP_CODE_MODE_LAUNCH = { command: BIN_LAUNCH.command, args: [...BIN_LAUNCH.args, "--code-mode"] };
export const MCP_LEGACY_LAUNCH = { command: BIN_LAUNCH.command, args: [...BIN_LAUNCH.args, "--legacy-tools"] };
export const shellQuote = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

// Native stdio clients cannot directly spawn npm's Windows command scripts.
export function globalMcpLaunch(opts = {}) {
    const launch = opts?.legacyTools ? MCP_LEGACY_LAUNCH : MCP_CODE_MODE_LAUNCH;
    return (opts.platform ?? process.platform) === "win32"
        ? { command: "node", args: [fileURLToPath(new URL("../../bin/plexer.js", import.meta.url)), ...launch.args] }
        : launch;
}

export function isPlexerEntry(entry) {
    const command = entry?.command;
    if (typeof command !== "string" || (entry.type && entry.type !== "command")) return false;
    if (command.includes("AGENT_HOOK_NODE") || command.includes("PLEXER_HOOK_RUNNER")) {
        // Only remove generated wrappers. A user hook can mention both the
        // override variable and the shim path without invoking Plexer.
        return (
            /^(?:_n="|_r=""; if |if \[ -f )/.test(command) &&
            /"\$_n" ["'][^\n]*[\\/]plexer-hooks\.cjs["'](?: ['"]?[\w-]+['"]?)?; _rc=\$\?;/.test(command) &&
            command.endsWith('exit "$_rc"')
        );
    }
    return /^\s*(?:node(?:\.exe)?\s+)?(?:"(?:(?:\\"|[^"])*[\\/])?plexer-hooks\.cjs"|'(?:[^']*[\\/])?plexer-hooks\.cjs'|(?:\S*[\\/])?plexer-hooks\.cjs)(?:\s+[\w-]+)?\s*$/.test(
        command,
    );
}

export function withoutPlexerHooks(entries) {
    const kept = [];
    for (const entry of entries) {
        if (!Array.isArray(entry?.hooks)) {
            if (!isPlexerEntry(entry)) kept.push(entry);
            continue;
        }
        const hooks = entry.hooks.filter((hook) => !isPlexerEntry(hook));
        if (hooks.length === entry.hooks.length) kept.push(entry);
        else if (hooks.length) kept.push({ ...entry, hooks });
    }
    return kept;
}

export function writeOwned(id, path, content, mode) {
    const existed = existsSync(path) && !dirExists(path);
    if (existed && readFileSync(path, "utf8") === content) {
        if (mode !== undefined && (statSync(path).mode & 0o777) !== mode) chmodSync(path, mode);
        return { id, path, action: "unchanged" };
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, content, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined) chmodSync(path, mode);
    return { id, path, action: existed ? "updated" : "created" };
}

export function projectDirExpression(host, platform = process.platform) {
    return platform === "win32" ? "." : `\${${host}_PROJECT_DIR:-.}`;
}

export function buildPortableRunnerProbe(projectDirExpr) {
    return `_r=""; if [ -n "\${PLEXER_HOOK_RUNNER:-}" ] && [ -f "$PLEXER_HOOK_RUNNER" ]; then _r="$PLEXER_HOOK_RUNNER"; else _pb="$(command -v plexer 2>/dev/null || true)"; if [ -n "$_pb" ]; then _pr="$(dirname -- "$(readlink -f "$_pb" 2>/dev/null || printf %s "$_pb")")/plexer-hook-run.sh"; [ -f "$_pr" ] && _r="$_pr"; fi; fi; if [ -z "$_r" ] && [ -f "${projectDirExpr}/node_modules/@plexer/cli/bin/plexer-hook-run.sh" ]; then _r="${projectDirExpr}/node_modules/@plexer/cli/bin/plexer-hook-run.sh"; fi`;
}

export function formatPlexerHookCommand(
    scriptPathExpr,
    arg = "",
    { fallbackJson = "{}", literal = false, platform = process.platform } = {},
) {
    const argSuffix = arg ? ` ${arg}` : "";
    if (platform === "win32") return `node "${String(scriptPathExpr).replace(/"/g, '\\"')}"${argSuffix}`;
    const emit = fallbackJson ? `printf '%s\\n' '${fallbackJson}'; ` : "";
    const quotedPath = literal ? shellQuote(scriptPathExpr) : `"${scriptPathExpr}"`;
    return `_n="\${AGENT_HOOK_NODE:-node}"; "$_n" ${quotedPath}${argSuffix}; _rc=$?; if [ "$_rc" -eq 126 ] || [ "$_rc" -eq 127 ]; then echo "[plexer-hook] warning: node failed to launch (exit $_rc); failing open" >&2; ${emit}exit 0; fi; exit "$_rc"`;
}

const HOOK_RUNNER = join(packageRootDir(), "bin", "plexer-hook-run.sh");

export function formatHostHookCommand(shimPath, sub = "", opts = {}) {
    const {
        portable = false,
        literal = !portable,
        projectDirExpr = ".",
        runnerPath = HOOK_RUNNER,
        quoteArg = true,
        platform = process.platform,
    } = opts;
    const arg = sub && quoteArg ? shellQuote(sub) : sub;
    const fallback = formatPlexerHookCommand(shimPath, arg, { literal, platform });
    if (platform === "win32") return fallback;
    const qShim = literal ? shellQuote(shimPath) : `"${shimPath}"`;
    const argSuffix = arg ? ` ${arg}` : "";
    if (portable) {
        return `${buildPortableRunnerProbe(projectDirExpr)}; if [ -n "$_r" ]; then exec sh "$_r" ${qShim}${argSuffix}; fi; ${fallback}`;
    }
    const qRunner = shellQuote(runnerPath);
    return `if [ -f ${qRunner} ]; then exec sh ${qRunner} ${qShim}${argSuffix}; fi; ${fallback}`;
}

export function readJsonObject(path) {
    if (!existsSync(path)) return { root: {}, existed: false };
    try {
        const root = JSON.parse(readFileSync(path, "utf8"));
        return root && typeof root === "object" && !Array.isArray(root) ? { root, existed: true } : "unparseable";
    } catch {
        return "unparseable";
    }
}

export function updateJsonConfig(id, path, mutate) {
    const loaded = readJsonObject(path);
    if (loaded === "unparseable") return { id, path, action: "skipped-unparseable" };
    const { root, existed } = loaded;
    const before = JSON.stringify(root);
    const next = mutate(root);
    if (next === "unparseable") return { id, path, action: "skipped-unparseable" };
    const target = next ?? root;
    if (JSON.stringify(target) === before) return { id, path, action: "unchanged" };
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, `${JSON.stringify(target, null, 2)}\n`);
    return { id, path, action: existed ? "updated" : "created" };
}

export function isManagedMcpEntry(entry) {
    if (!entry || entry.disabled === true || entry.enabled === false) return false;
    if (entry.type && !["local", "stdio"].includes(entry.type)) return false;
    if (Object.keys(entry).some((key) => /url$|^endpoint$/i.test(key))) return false;
    const { command, args } = entry;
    const launch = Array.isArray(command) ? command : [command, ...(Array.isArray(args) ? args : [])];
    const offset =
        launch[0] === "plexer" ? 1 : launch[0] === "node" && /[\\/]bin[\\/]plexer\.js$/.test(launch[1]) ? 2 : 0;
    return (
        offset > 0 &&
        launch[offset] === "mcp" &&
        (launch.length === offset + 1 ||
            (launch.length === offset + 2 && ["--code-mode", "--legacy-tools"].includes(launch[offset + 1])))
    );
}

export function mergeJsonKey(id, path, topKey, entry) {
    return updateJsonConfig(id, path, (root) => {
        const bucket = (root[topKey] ??= {});
        if (typeof bucket !== "object" || bucket === null || Array.isArray(bucket)) return "unparseable";
        const previous = bucket.plexer;
        if (previous != null && (typeof previous !== "object" || Array.isArray(previous))) return "unparseable";
        if (Object.hasOwn(bucket, "plexer") && !isManagedMcpEntry(previous)) return;
        bucket.plexer = { ...previous, ...entry };
    });
}
