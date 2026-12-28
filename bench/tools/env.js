/** A clean environment, so no tool finds a language server, a user config or another tool's index. */
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { CACHE } from "../corpus.js";

const LANGUAGE_SERVERS = [
    "typescript-language-server",
    "tsserver",
    "pyright-langserver",
    "basedpyright-langserver",
    "pylsp",
    "gopls",
    "rust-analyzer",
    "luau-lsp",
];

/** System commands plus Node. Fails when a language server is reachable, because those also produce the answers. */
function cleanPath() {
    const bin = join(CACHE, "bin");
    mkdirSync(bin, { recursive: true });
    if (!existsSync(join(bin, "node"))) symlinkSync(process.execPath, join(bin, "node"));
    const dirs = [bin, "/usr/bin", "/bin"];
    const reachable = LANGUAGE_SERVERS.filter((name) => dirs.some((dir) => existsSync(join(dir, name))));
    if (reachable.length) throw new Error(`language servers on the benchmark PATH: ${reachable.join(", ")}`);
    return dirs.join(delimiter);
}

export function cleanEnv(tool, extra = {}) {
    const home = join(CACHE, "homes", tool);
    const tmp = join(CACHE, "tmp", tool);
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    return { PATH: cleanPath(), HOME: home, TMPDIR: tmp, LANG: "C.UTF-8", ...extra };
}

export const lineSpan = (span) =>
    /^L(\d+)(?:-L?(\d+))?$/
        .exec(span ?? "")
        ?.slice(1)
        .map((n) => (n ? Number(n) : null)) ?? [null, null];

export function runTool(command, args, { cwd, env, input, timeout = 300_000 }) {
    return execFileSync(command, args, {
        cwd,
        env,
        input,
        timeout,
        encoding: "utf8",
        maxBuffer: 1 << 28,
        stdio: ["pipe", "pipe", "pipe"],
    });
}

/** Runs a search. Tools exit with status 1 when nothing matches; that is an answer, and a crash is not. */
export function search(run, root, args) {
    try {
        return run(root, args);
    } catch (error) {
        if (error.status === 1 && !/\bat .+:\d+:\d+/.test(error.stderr) && (error.stdout || !error.stderr))
            return error.stdout;
        throw error;
    }
}
