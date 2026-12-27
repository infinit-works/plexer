import { existsSync } from "node:fs";
import { join } from "node:path";
import { contextDirFor, relPosix, stripTrailingSlashes } from "../util/paths.js";
import { appendGitignoreEntry, readJson, tryLstatSync, tryReadFileSync, writeFileAtomic } from "../util/fs.js";

export { contextDirFor };
export const CACHE_DIR = ".cache";
export const GRAPH_DIR = ".graph";
const GRAPH_FILE = "wiring.json";

export const wiringPath = (outDir) => join(outDir, GRAPH_DIR, GRAPH_FILE);

export function readGraph(path) {
    const g = readJson(path);
    return g && g.meta?.version === 1 && Array.isArray(g.nodes) ? g : null;
}

export function envTruthy(name) {
    const v = String(process.env[name] ?? "")
        .trim()
        .toLowerCase();
    return v !== "" && v !== "0" && v !== "false" && v !== "no" && v !== "off";
}

export function ensureGitignored(root, contextDir) {
    if (envTruthy("PLEXER_NO_GITIGNORE")) return;
    const rel = relPosix(root, contextDir);
    if (rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\")) {
        appendGitignoreEntry(
            root,
            stripTrailingSlashes(rel),
            "plexer's local graph cache — regenerable, not committed (run `plexer build`).",
        );
    }
}

export function ensureSearchable(root, contextDir) {
    if (envTruthy("PLEXER_NO_IGNORE")) return;
    const rel = relPosix(root, contextDir);
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return;
    const dir = stripTrailingSlashes(rel);
    const entry = `!${dir}/`;
    const path = join(root, ".ignore");
    const st = tryLstatSync(path);
    if (existsSync(path) && (!st || st.isSymbolicLink())) return;
    const current = tryReadFileSync(path, "utf8") ?? "";
    const lines = current.split(/\r?\n/).map((l) => l.trim());
    const healthEntry = `${dir}/.health/`;
    if (lines.includes(entry)) {
        if (!lines.includes(healthEntry)) {
            const sep = current.endsWith("\n") || current === "" ? "" : "\n";
            try {
                writeFileAtomic(path, `${current}${sep}${healthEntry}\n`);
            } catch (err) {
                if (!(err && typeof err === "object" && "code" in err)) throw err;
            }
        }
        return;
    }
    const gap = current === "" ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    const block = `${gap}# plexer's cards are gitignored but should stay greppable: ripgrep reads\n# .ignore before .gitignore, so this re-admits the tree to search only.\n${entry}\n${dir}/${CACHE_DIR}/\n${dir}/${GRAPH_DIR}/\n${healthEntry}\n`;
    try {
        writeFileAtomic(path, current + block);
    } catch (err) {
        if (!(err && typeof err === "object" && "code" in err)) throw err;
    }
}
