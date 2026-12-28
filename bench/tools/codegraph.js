/** colbymchenry/codegraph, installed from npm. */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CACHE } from "../corpus.js";
import { cleanEnv, runTool, search } from "./env.js";

const cli = join(CACHE, "tools", "codegraph", "node_modules", ".bin", "codegraph");
export const env = cleanEnv("codegraph", { CODEGRAPH_TELEMETRY: "0", DO_NOT_TRACK: "1", CODEGRAPH_NO_DAEMON: "1" });
export const run = (root, args, options) => runTool(cli, args, { cwd: root, env, ...options });

export const version = () => run(CACHE, ["--version"]).trim();
export const index = (root) => {
    run(root, ["init", "."]);
};

/**
 * `codegraph callers` returns both resolved (`provenance IS NULL`) and synthesized (`provenance = 'heuristic'`)
 * edges by default, so no default tier filter is applied here; both tiers are exposed separately in `tiers`.
 */
export function graph(root) {
    const db = new DatabaseSync(join(root, ".codegraph", "codegraph.db"), { readOnly: true });
    const rows = db
        .prepare(`SELECT t.name, t.file_path file, t.start_line start, t.end_line end, s.file_path user, s.start_line userStart, s.end_line userEnd, e.line, e.kind, e.provenance
        FROM edges e JOIN nodes t ON t.id = e.target JOIN nodes s ON s.id = e.source WHERE e.kind <> 'contains'`)
        .all();
    const nodes = db
        .prepare(
            "SELECT name, file_path file, start_line start, end_line end FROM nodes WHERE kind NOT IN ('file', 'import')",
        )
        .all();
    db.close();
    const links = rows.map((row) => ({
        name: row.name,
        file: row.file,
        start: row.start,
        end: row.end,
        by: { file: row.user, start: row.userStart, end: row.userEnd },
        sites: row.line ? [row.line] : [],
        tier: row.provenance || "resolved",
        isImport: row.kind === "imports",
    }));
    return { nodes, links };
}

/** UserPromptSubmit hook: reads `{ prompt, cwd }` on stdin and prints `<codegraph_context>` (or empty when skipped). */
function promptHook(root, prompt) {
    const input = JSON.stringify({ prompt, cwd: root });
    try {
        const output = run(root, ["prompt-hook"], { input });
        if (!output.trim()) return "";
        if (output.trimStart().startsWith("{")) {
            try {
                const json = JSON.parse(output);
                return json.hookSpecificOutput?.additionalContext ?? output;
            } catch {
                return output;
            }
        }
        return output;
    } catch (error) {
        if (error.status === 1 && !/\bat .+:\d+:\d+/.test(error.stderr) && (error.stdout || !error.stderr))
            return error.stdout;
        throw error;
    }
}

/** `explore` prints what codegraph_explore, its one default MCP tool, returns. */
export const searches = {
    explore: (root, question) => search(run, root, ["explore", question]),
    "prompt hook": promptHook,
    // Each result is a name with its place on the next line. Joined, the scorer reads them as one.
    query: (root, question) =>
        search(run, root, ["query", question, "--limit", "50"]).replace(/^(\w+ +\S+)\n +(?=\S+:\d+$)/gm, "$1 "),
    context: (root, question) => search(run, root, ["context", question]),
};
export const defaultSearch = "explore";

export const speed = {
    command: [cli],
    build: () => ["init", "."],
    update: () => ["sync"],
    ask: (root, question) => ["explore", question],
    callers: (root, name) => ["callers", name],
    server: () => ["serve", "--mcp"],
    serverEnv: {},
    call: (root, question) => ({ name: "codegraph_explore", arguments: { query: question } }),
    remove: [".codegraph"],
};
