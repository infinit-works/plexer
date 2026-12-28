/** DeusData/codebase-memory-mcp, built from its release tag. It stores one line per call and none for other uses. */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CACHE } from "../corpus.js";
import { cleanEnv, runTool, search } from "./env.js";

const cli = join(CACHE, "tools", "cbm", "codebase-memory-mcp");
export const env = cleanEnv("codebase-memory");
export const run = (root, args, options) => runTool(cli, args, { cwd: root, env, ...options });
const USES = [
    "CALLS",
    "CALL_REFERENCE",
    "USAGE",
    "WRITES",
    "IMPLEMENTS",
    "INHERITS",
    "IMPORTS",
    "DECORATES",
    "OVERRIDE",
    "EXTENDS",
    "HANDLES",
];

export const version = () => run(CACHE, ["--version"]).trim().split(" ").at(-1);
/** The index command answers with the name it stored the project under, which is not always the name it was given. */
const stored = new Map();
const project = (root) => stored.get(root) ?? root.split("/").at(-1);

/** Starts from nothing: a re-index would keep facts from the previous commit's database. */
export function index(root) {
    for (const file of readdirSync(store()).filter((name) => name.startsWith(`${project(root)}.db`)))
        rmSync(join(store(), file), { force: true });
    stored.set(
        root,
        JSON.parse(run(root, ["cli", "--quiet", "index_repository", "--repo-path", root, "--name", project(root)]))
            .project,
    );
}

function store() {
    const dir = join(env.HOME, ".cache", "codebase-memory-mcp");
    mkdirSync(dir, { recursive: true });
    return dir;
}

/** Its service leaves other databases in the same folder, some without tables, so only the project's own one is opened. */
function database(root) {
    const db = new DatabaseSync(join(store(), `${project(root)}.db`), { readOnly: true });
    if (db.prepare("SELECT 1 FROM projects WHERE root_path = ?").get(root)) return db;
    throw new Error(`codebase-memory-mcp has no index for ${root}`);
}

export function confidenceTier(type, confidence) {
    if (confidence === null || confidence === undefined || Number.isNaN(Number(confidence))) return type;
    return `${type}:${Number(confidence) >= 0.8 ? "high" : "low"}`;
}

export function graph(root) {
    const db = database(root);
    const rows = db
        .prepare(`SELECT t.name, t.file_path file, t.start_line start, t.end_line end, s.file_path user, s.start_line userStart, s.end_line userEnd,
        json_extract(e.properties, '$.line') line, e.type, json_extract(e.properties, '$.confidence') confidence
        FROM edges e JOIN nodes t ON t.id = e.target_id JOIN nodes s ON s.id = e.source_id
        WHERE e.type IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(USES));
    const nodes = db
        .prepare("SELECT name, file_path file, start_line start, end_line end FROM nodes WHERE start_line > 0")
        .all();
    db.close();
    const links = rows.map((row) => ({
        name: row.name,
        file: row.file,
        start: row.start,
        end: row.end,
        by: { file: row.user, start: row.userStart, end: row.userEnd },
        sites: row.line ? [row.line] : [],
        tier: confidenceTier(row.type, row.confidence),
        isImport: row.type === "IMPORTS",
    }));
    return { nodes, links };
}

/** `query` is the documented way to search by sentence. Its semantic search takes single keywords instead. */
const searchGraph = (root, question, extra = []) =>
    search(run, root, ["cli", "--quiet", "search_graph", "--project", project(root), "--query", question, ...extra])
        // Rows start with the project name, which here holds this cache's long path. A normal checkout has a short one.
        .replaceAll(project(root), root.split("/").at(-1));
export const searches = {
    search_graph: (root, question) => searchGraph(root, question),
    "search_graph, more rows": (root, question) =>
        searchGraph(root, question, ["--max-output-tokens", "8000", "--limit", "200"]),
};
export const defaultSearch = "search_graph";

export const speed = {
    command: [cli],
    build: (root) => ["cli", "--quiet", "index_repository", "--repo-path", root, "--name", project(root)],
    onBuild(root, out) {
        if (!out?.trim()) return;
        const parsed = JSON.parse(out);
        if (parsed?.project) stored.set(root, parsed.project);
    },
    projectName: (root) => project(root),
    update: (root) => ["cli", "--quiet", "index_repository", "--repo-path", root, "--name", project(root)],
    ask: (root, question) => ["cli", "--quiet", "search_graph", "--project", project(root), "--query", question],
    callers: (root, name) => [
        "cli",
        "--quiet",
        "trace_path",
        "--project",
        project(root),
        "--function-name",
        name,
        "--direction",
        "inbound",
        "--depth",
        "1",
    ],
    // Its command line is slower without the background service that agent sessions keep running.
    before: ["daemon", "start"],
    after: ["daemon", "stop"],
    server: () => [],
    serverEnv: {},
    call: (root, question) => ({ name: "search_graph", arguments: { project: project(root), query: question } }),
    remove: [join(env.HOME, ".cache", "codebase-memory-mcp")],
};
