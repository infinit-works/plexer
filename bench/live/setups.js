/** What Claude Code works with, installed as each tool's own instructions say. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { CACHE } from "../corpus.js";

const ROOT = resolve(import.meta.dirname, "../..");
const TOOL = "/root/.local/tool";

/** Plexer as npm would publish it from the current commit. */
function packPlexer() {
    const commit = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(),
        prefix = join(CACHE, "live", `plexer-${commit}`);
    if (existsSync(join(prefix, "bin/plexer"))) return prefix;
    if (
        execFileSync("git", ["status", "--porcelain", "--", "src", "bin", "skills", "package.json"], { cwd: ROOT })
            .length
    )
        throw new Error("commit the changes to Plexer first: the sessions use a released version");
    mkdirSync(prefix, { recursive: true });
    const npm = (...args) =>
        execFileSync("npm", [...args, "--loglevel=error"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
    npm("pack", "--pack-destination", prefix);
    const [archive] = readdirSync(prefix).filter((name) => name.endsWith(".tgz"));
    npm("install", "--global", "--prefix", prefix, join(prefix, archive));
    return prefix;
}

export const SETUPS = {
    none: { commands: [], isUse: () => false },
    plexer: {
        prefix: packPlexer,
        path: `${TOOL}/bin`,
        commands: [["plexer", "init"]],
        isUse: ({ name, input }) => (name === "Bash" ? /\bplexer\b/.test(input.command) : input.skill === "plexer"),
    },
    codegraph: {
        prefix: () => join(CACHE, "tools", "codegraph"),
        path: `${TOOL}/node_modules/.bin`,
        env: { CODEGRAPH_TELEMETRY: "0", DO_NOT_TRACK: "1" },
        commands: [
            ["codegraph", "install", "--target=claude", "--yes"],
            ["codegraph", "init"],
        ],
        isUse: ({ name, input }) => name.startsWith("mcp__codegraph") || /\bcodegraph\b/.test(input.command ?? ""),
    },
};

/** The sandbox options of a task with a tool added. */
export function withSetup(options, name) {
    const { prefix, path, env = {} } = SETUPS[name];
    if (!prefix) return options;
    return {
        ...options,
        env: { ...options.env, ...env, PATH: [...(options.env.PATH ?? []), path] },
        mounts: { ...options.mounts, ".local/tool": prefix() },
    };
}
