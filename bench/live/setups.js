/** What Claude Code works with, installed as each tool's own instructions say. */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CACHE } from "../corpus.js";

const ROOT = resolve(import.meta.dirname, "../..");
const TOOL = "/root/.local/tool";

/** Plexer as npm would publish it from the current commit. Safe under concurrent callers. */
export function packPlexer() {
    const commit = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(),
        prefix = join(CACHE, "live", `plexer-${commit}`);
    if (existsSync(join(prefix, "bin/plexer"))) return prefix;
    if (
        execFileSync("git", ["status", "--porcelain", "--", "src", "bin", "skills", "rules", "package.json"], {
            cwd: ROOT,
        }).length
    )
        throw new Error("commit the changes to Plexer first: the sessions use a released version");
    mkdirSync(join(CACHE, "live"), { recursive: true });
    const stage = join(CACHE, "live", `.plexer-${commit}-${process.pid}-${randomBytes(4).toString("hex")}`);
    mkdirSync(stage, { recursive: true });
    try {
        const npm = (...args) =>
            execFileSync("npm", [...args, "--loglevel=error"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
        npm("pack", "--pack-destination", stage);
        const [archive] = readdirSync(stage).filter((name) => name.endsWith(".tgz"));
        npm("install", "--global", "--prefix", stage, join(stage, archive));
        try {
            renameSync(stage, prefix);
        } catch {
            // Another concurrent worker finished installing into prefix first.
            if (!existsSync(join(prefix, "bin/plexer")))
                throw new Error(`failed to install packed Plexer at ${prefix}`);
            rmSync(stage, { recursive: true, force: true });
        }
    } catch (err) {
        rmSync(stage, { recursive: true, force: true });
        throw err;
    }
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
