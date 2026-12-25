/** DeusData/codebase-memory-mcp, built from its release tag. It stores one line per call and none for other uses. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CACHE } from "../corpus.js";
import { cleanEnv, runTool } from "./env.js";

const cli = join(CACHE, "tools", "cbm", "codebase-memory-mcp");
export const env = cleanEnv("codebase-memory");
export const run = (root, args, options) => runTool(cli, args, { cwd: root, env, ...options });
const USES = ["CALLS", "CALL_REFERENCE", "USAGE", "WRITES", "IMPLEMENTS", "INHERITS", "OVERRIDE", "IMPORTS"];

export const version = () => run(CACHE, ["--version"]).trim().split(" ").at(-1);
export const index = (root) => { run(root, ["cli", "--quiet", "index_repository", "--repo-path", root]); };

function database(root) {
    const dir = join(env.HOME, ".cache", "codebase-memory-mcp");
    for (const file of existsSync(dir) ? readdirSync(dir) : []) {
        if (!file.endsWith(".db") || file.startsWith("_") || file === "activity.db") continue;
        const db = new DatabaseSync(join(dir, file), { readOnly: true });
        if (db.prepare("SELECT 1 FROM projects WHERE root_path = ?").get(root)) return db;
        db.close();
    }
    throw new Error(`codebase-memory-mcp has no index for ${root}`);
}

export function links(root) {
    const db = database(root);
    const rows = db.prepare(`SELECT t.name, t.file_path file, t.start_line start, t.end_line end, s.file_path user, s.start_line userStart, s.end_line userEnd,
        json_extract(e.properties, '$.line') line, e.type FROM edges e JOIN nodes t ON t.id = e.target_id JOIN nodes s ON s.id = e.source_id
        WHERE e.type IN (${USES.map(() => "?").join()})`).all(...USES);
    db.close();
    return rows.map((row) => ({ name: row.name, file: row.file, start: row.start, end: row.end, by: { file: row.user, start: row.userStart, end: row.userEnd }, sites: row.line ? [row.line] : [], tier: row.type }));
}
