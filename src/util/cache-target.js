import { lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { tryCloseSync } from "./fs.js";
import { contextDirFor } from "./paths.js";
import { readCardManifest, updateCardManifest } from "./card-ownership.js";

const inspect = (path) => lstatSync(path, { throwIfNoEntry: false });
const internal = new Set([".cache", ".graph", ".health"]);
const INDEX_HEADER = "# plexer — repo map\n";
const INDEX_HEADER_BYTES = Buffer.byteLength(INDEX_HEADER, "utf8");

export function isGeneratedIndex(file) {
    const stat = inspect(file);
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size < INDEX_HEADER_BYTES || stat.size >= 1024 * 1024) return false;
    let fd = null;
    try {
        fd = openSync(file, "r");
        const buf = Buffer.allocUnsafe(INDEX_HEADER_BYTES);
        const bytesRead = readSync(fd, buf, 0, INDEX_HEADER_BYTES, 0);
        return bytesRead === INDEX_HEADER_BYTES && buf.toString("utf8") === INDEX_HEADER;
    } finally {
        if (fd !== null) tryCloseSync(fd);
    }
}

function isWorkspaceIndex(file) {
    const stat = inspect(file);
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return false;
    try {
        const ws = JSON.parse(readFileSync(file, "utf8"));
        return (
            ws?.version === 1 &&
            Object.keys(ws).length === 2 &&
            Array.isArray(ws.children) &&
            ws.children.every((child) => typeof child === "string")
        );
    } catch (err) {
        if (err instanceof SyntaxError) return false;
        throw err;
    }
}

export function assertCacheTarget(root, out = contextDirFor(root)) {
    const refuse = () => {
        throw new Error(`Refusing unsafe Plexer cache directory: ${out}`);
    };
    const stat = inspect(out);
    if (!stat) return;
    if (!stat.isDirectory()) refuse();
    const actual = realpathSync(out);
    const rel = relative(actual, realpathSync(root));
    const home = homedir();
    if (
        (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) ||
        (home && inspect(home) && !relative(actual, realpathSync(home)))
    )
        refuse();
    const entries = readdirSync(out, { withFileTypes: true });
    let generated = false;
    for (const entry of entries) {
        const name = entry.name;
        if (name.toLowerCase() === ".git" || entry.isSymbolicLink() || (internal.has(name) && !entry.isDirectory()))
            refuse();
        if (name === "INDEX.md") {
            if (!isGeneratedIndex(join(out, name))) refuse();
            generated = true;
        }
        if (name === "workspace.json") {
            if (!isWorkspaceIndex(join(out, name))) refuse();
            generated = true;
        }
    }
    if (!generated && entries.some(({ name }) => !internal.has(name))) refuse();
    for (const path of [".cache/index.sqlite", ".graph/wiring.json", ".cache/config.json"]) {
        const artifact = inspect(join(out, path));
        if (artifact && (!artifact.isFile() || artifact.nlink !== 1)) refuse();
        if (artifact && (path === ".cache/index.sqlite" || path === ".graph/wiring.json")) generated = true;
    }
    return generated;
}

// A directory name never confers ownership of the entire subtree.
export function removeCacheFiles(root, out, { apply = true, keepConfig = false } = {}) {
    if (!assertCacheTarget(root, out)) return "absent";
    const cache = join(out, ".cache");
    if (inspect(join(cache, ".sync.lock"))) throw new Error("Plexer cache is locked");
    if (!apply) return "removed";
    updateCardManifest(resolve(out), readCardManifest(out), new Map());
    const remove = (file) => {
        const st = inspect(file);
        if (st?.isFile() && st.nlink === 1) unlinkSync(file);
    };
    if (inspect(cache)) {
        for (const file of readdirSync(cache)) {
            if ((file === "config.json" || file === "middleware.json") && keepConfig) continue;
            if (
                /^(?:index\.sqlite(?:-wal|-shm)?|(?:dossier|git-history|owners|config|middleware|stats)\.json|fingerprint\.[a-f0-9]+\.(?:json|delta\.jsonl)|.+\.(?:tmp|seed\.\d+|wt\.\d+\.\d+\.tmp))$/.test(
                    file,
                )
            ) {
                remove(join(cache, file));
            }
        }
    }
    const graphDir = join(out, ".graph");
    if (inspect(graphDir)) {
        for (const file of readdirSync(graphDir)) {
            if (/^wiring\.json(?:\..+)?$/.test(file)) remove(join(graphDir, file));
        }
    }
    remove(join(out, "INDEX.md"));
    if (!keepConfig) remove(join(out, "workspace.json"));
    for (const dir of [cache, graphDir, out]) {
        if (inspect(dir) && !readdirSync(dir).length) rmdirSync(dir);
    }
    return inspect(out) ? "removed" : "deleted";
}
