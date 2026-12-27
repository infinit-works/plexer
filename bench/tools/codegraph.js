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

export function graph(root) {
    const db = new DatabaseSync(join(root, ".codegraph", "codegraph.db"), { readOnly: true });
    const rows = db
        .prepare(`SELECT t.name, t.file_path file, t.start_line start, t.end_line end, s.file_path user, s.start_line userStart, s.end_line userEnd, e.line, e.kind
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
        tier: row.kind,
    }));
    return { nodes, links };
}

/** `explore` prints what codegraph_explore, its one default MCP tool, returns. */
export const searches = {
    explore: (root, question) => search(run, root, ["explore", question]),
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
