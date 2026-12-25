/** Plexer, from this checkout or from PLEXER_BENCH_ROOT (used to compare against a baseline commit). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnv, lineSpan, runTool } from "./env.js";

export const source = resolve(process.env.PLEXER_BENCH_ROOT ?? join(import.meta.dirname, "..", ".."));
const cli = join(source, "bin", "plexer.js");
export const env = cleanEnv("plexer");
export const run = (root, args, options) => runTool(process.execPath, [cli, "--no-daemon", ...args], { cwd: root, env, ...options });

export const version = () => JSON.parse(readFileSync(join(source, "package.json"), "utf8")).version;
export const index = (root) => { run(root, ["build"]); };

/** `plexer callers` leaves interface dispatch out by default, so those links carry their own tier. */
export const defaultTiers = ["extracted", "inferred"];

export async function links(root) {
    const { loadGraphCached } = await import(pathToFileURL(join(source, "src", "context", "graph-store.js")));
    const { nodes, edges } = loadGraphCached(join(root, "plexer"));
    const byId = new Map(nodes.map((node) => [node.id, node]));
    return edges.filter((edge) => edge.relation !== "contains" && edge.relation !== "doc_link").flatMap((edge) => {
        const target = byId.get(edge.target), user = byId.get(edge.source);
        if (!target || !user) return [];
        const [start, end] = lineSpan(target.span), [from, to] = lineSpan(user.span);
        return { name: target.name, file: target.path, start, end: end ?? start, by: { file: user.path, start: from, end: to ?? from }, sites: edge.sites ?? [], tier: edge.confidence };
    });
}
