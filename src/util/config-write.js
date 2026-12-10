import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { dirExists } from "./fs.js";

export const BIN_LAUNCH = { command: "plexer", args: ["mcp"] };
export const isPlexerEntry = (entry) => JSON.stringify(entry ?? "").includes("plexer-hooks.cjs");

export function writeOwned(id, path, content, mode) {
    const existed = existsSync(path) && !dirExists(path);
    if (existed && readFileSync(path, "utf8") === content) {
        if (mode !== undefined && (statSync(path).mode & 0o777) !== mode) chmodSync(path, mode);
        return { id, path, action: "unchanged" };
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    if (mode !== undefined) chmodSync(path, mode);
    return { id, path, action: existed ? "updated" : "created" };
}

export function buildPortableRunnerProbe(projectDirExpr) {
    return `_r=""; if [ -n "\${PLEXER_HOOK_RUNNER:-}" ] && [ -f "$PLEXER_HOOK_RUNNER" ]; then _r="$PLEXER_HOOK_RUNNER"; else _pb="$(command -v plexer 2>/dev/null || true)"; if [ -n "$_pb" ]; then _pr="$(dirname -- "$(readlink -f "$_pb" 2>/dev/null || printf %s "$_pb")")/plexer-hook-run.sh"; [ -f "$_pr" ] && _r="$_pr"; fi; fi; if [ -z "$_r" ] && [ -f "${projectDirExpr}/node_modules/@plexer/cli/bin/plexer-hook-run.sh" ]; then _r="${projectDirExpr}/node_modules/@plexer/cli/bin/plexer-hook-run.sh"; fi`;
}

export function formatPlexerHookCommand(scriptPathExpr, arg = "", { fallbackJson = "{}" } = {}) {
    const argSuffix = arg ? ` ${arg}` : "";
    if (process.platform === "win32") return `node "${scriptPathExpr}"${argSuffix}`;
    const emit = fallbackJson ? `printf '%s\\n' '${fallbackJson}'; ` : "";
    return `_n="\${AGENT_HOOK_NODE:-node}"; "$_n" "${scriptPathExpr}"${argSuffix}; _rc=$?; if [ "$_rc" -eq 126 ] || [ "$_rc" -eq 127 ]; then echo "[plexer-hook] warning: node failed to launch (exit $_rc); failing open" >&2; ${emit}exit 0; fi; exit "$_rc"`;
}

export function readJsonObject(path) {
    if (!existsSync(path)) return { root: {}, existed: false };
    try {
        const root = JSON.parse(readFileSync(path, "utf8"));
        return root && typeof root === "object" && !Array.isArray(root) ? { root, existed: true } : "unparseable";
    } catch { return "unparseable"; }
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
    writeFileSync(path, `${JSON.stringify(target, null, 2)}\n`);
    return { id, path, action: existed ? "updated" : "created" };
}

export function mergeJsonKey(id, path, topKey, entry) {
    return updateJsonConfig(id, path, (root) => {
        const bucket = (root[topKey] ??= {});
        if (typeof bucket !== "object" || bucket === null || Array.isArray(bucket)) return "unparseable";
        bucket.plexer = entry;
    });
}
