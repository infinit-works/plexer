/** Plexer from this checkout or from PLEXER_BENCH_ROOT. Imported as `plexer.js?baseline`, it is an older commit of Plexer. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CACHE } from "../corpus.js";
import { cleanEnv, lineSpan, runTool, search } from "./env.js";

/** The commit just before this benchmark was written. Move it to the last published version after a release. */
export const BASELINE = "0e05d44";
const isBaseline = import.meta.url.endsWith("?baseline");
export const source = isBaseline
    ? join(CACHE, "baseline", BASELINE)
    : resolve(process.env.PLEXER_BENCH_ROOT ?? join(import.meta.dirname, "..", ".."));
const cli = join(source, "bin", "plexer.js");
export const env = cleanEnv(isBaseline ? "baseline" : "plexer");
export const run = (root, args, options) =>
    runTool(process.execPath, [cli, "--no-daemon", ...args], { cwd: root, env, ...options });

export const version = () => JSON.parse(readFileSync(join(source, "package.json"), "utf8")).version;
export const index = (root) => {
    run(root, ["build"]);
};

/** `plexer callers` leaves interface dispatch out by default, so those links carry their own tier. */
export const defaultTiers = ["extracted", "inferred"];

export async function graph(root) {
    const { loadGraphCached } = await import(pathToFileURL(join(source, "src", "context", "graph-store.js")));
    const { nodes, edges } = loadGraphCached(join(root, "plexer"));
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const place = ({ name, path, span }) => {
        const [start, end] = lineSpan(span);
        return { name, file: path, start, end: end ?? start };
    };
    const links = edges
        .filter((edge) => edge.relation !== "contains" && edge.relation !== "doc_link")
        .flatMap((edge) => {
            const target = byId.get(edge.target),
                user = byId.get(edge.source);
            if (!target || !user) return [];
            return {
                ...place(target),
                by: place(user),
                sites: edge.sites ?? [],
                tier: edge.confidence,
                isImport: edge.relation === "imports",
            };
        });
    return { nodes: nodes.map(place), links };
}

const hook = (event) => [
    "sh",
    join(source, "bin", "plexer-hook-run.sh"),
    join(source, "bin", "plexer-hook-client.cjs"),
    event,
];
let prompts = 0;

/** What Claude Code gets to read before it sees the prompt. Every prompt is the first of its session. */
function promptHook(root, prompt) {
    const [command, ...args] = hook("user-prompt-submit"),
        session = `bench-${process.pid}-${prompts++}`;
    const input = JSON.stringify({
        session_id: session,
        prompt_id: "p1",
        cwd: root,
        hook_event_name: "UserPromptSubmit",
        prompt,
    });
    const output = runTool(command, args, { cwd: root, env: { ...env, PLEXER_NO_DAEMON: "1" }, input });
    return output.trim() ? (JSON.parse(output).hookSpecificOutput?.additionalContext ?? "") : "";
}

/** SKILL.md tells agents to start with `explore`. */
export const searches = {
    explore: (root, question) => search(run, root, ["explore", question]),
    "prompt hook": promptHook,
};
export const defaultSearch = "explore";

/** What the speed suite runs. `update` is empty because Plexer refreshes its own index when asked a question. */
export const speed = {
    command: [process.execPath, cli, "--no-daemon"],
    build: () => ["build"],
    update: null,
    ask: (root, question) => ["explore", question],
    callers: (root, name) => ["callers", name],
    server: () => ["mcp"],
    serverEnv: { PLEXER_DAEMON_IDLE_MS: "20000" },
    call: (root, question) => ({
        name: "plexer_batch",
        arguments: { ops: [{ op: isBaseline ? "ask" : "explore", query: question }] },
    }), // the older server has no `explore`
    hook: hook("post-tool-use"),
    hooks: {
        prompt: hook("user-prompt-submit"),
        postEdit: hook("post-tool-use"),
        stop: hook("stop"),
        agyPreInvocation: hook("agy-pre-invocation"),
        agyPostTool: hook("agy-post-tool"),
        agyStop: hook("agy-stop"),
    },
    remove: ["plexer", join(env.HOME, ".cache", "plexer")], // the second holds parsed files of earlier builds
};
