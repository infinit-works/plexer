/** Whole-project type checks. Each returns errors as "file:line\tmessage", tests included. */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { CACHE } from "../corpus.js";

const tool = (...parts) => join(CACHE, "tools", ...parts);

function output(command, args, root, env) {
    const result = spawnSync(command, args, {
        cwd: root,
        env: { ...process.env, ...env },
        encoding: "utf8",
        maxBuffer: 1 << 28,
    });
    if (result.error || result.signal) throw result.error ?? new Error(`${command} was stopped by ${result.signal}`);
    return result;
}

/** Python errors that mean code fails when it runs, besides syntax errors, which have no rule. Purely typed complaints break nothing. */
const PYTHON_RULES = new Set([
    "reportMissingImports",
    "reportAttributeAccessIssue",
    "reportCallIssue",
    "reportUndefinedVariable",
]);

/**
 * Files each check covers. A warning about any other file is not judged: hono checks only src, zod leaves out its docs, Go skips folders that start
 * with an underscore, and no checker reads docs.
 */
export const COVERS = {
    typescript: /^(?:src\/|packages\/(?!docs\/)).*(?<!\.d)\.tsx?$/,
    python: /^(?:src|tests)\/.*\.py$/,
    go: /^(?!(?:.*\/)?[_.]).*\.go$/,
    rust: /^(?!fuzz\/).*\.rs$/,
    luau: /^(?:src|tests?|bench)\/.*\.luau$/,
};

export const CHECK = {
    typescript(root) {
        const config = ["tsconfig.spec.json", "tsconfig.json"].find((name) => existsSync(join(root, name)));
        const { stdout } = output(
            tool("ts7", "node_modules", ".bin", "tsc"),
            ["--noEmit", "--pretty", "false", "-p", config],
            root,
        );
        // 6133 and 6196 report unused names.
        return [...stdout.matchAll(/^(\S[^(\n]*)\((\d+),\d+\): error (TS(?!6133|6196)\d+: .*)$/gm)].map(
            ([, file, line, message]) => `${file}:${line}\t${message}`,
        );
    },
    python(root) {
        writeFileSync(
            join(root, "pyrightconfig.json"),
            JSON.stringify({ include: ["src", "tests"], venvPath: ".", venv: ".venv", typeCheckingMode: "basic" }),
        );
        const { stdout } = output(tool("scip", "node_modules", ".bin", "pyright"), ["--outputjson"], root);
        return JSON.parse(stdout)
            .generalDiagnostics.filter((d) => d.severity === "error" && (!d.rule || PYTHON_RULES.has(d.rule)))
            .map((d) => `${relative(root, d.file)}:${d.range.start.line + 1}\t${d.message.split("\n")[0]}`);
    },
    go(root) {
        const { stdout, stderr, status } = output(tool("go", "gocheck"), [root], root);
        if (status) throw new Error(stderr);
        return stdout.split("\n").filter(Boolean);
    },
    rust(root) {
        // Incremental state is kept per change: hundreds of edits to clap filled 20 GB.
        const { stdout } = output(
            "cargo",
            ["check", "-q", "--workspace", "--all-targets", "--keep-going", "--message-format=json"],
            root,
            { CARGO_INCREMENTAL: "0", CARGO_PROFILE_DEV_DEBUG: "0" },
        );
        const errors = [];
        for (const line of stdout.split("\n")) {
            const { reason, message } = line.startsWith("{") ? JSON.parse(line) : {};
            if (reason !== "compiler-message" || message.level !== "error") continue;
            for (const span of message.spans.filter((s) => s.is_primary)) {
                let at = span;
                while (at.expansion) at = at.expansion.span;
                errors.push(`${at.file_name}:${at.line_start}\t${message.message}`);
            }
        }
        return errors;
    },
    /** Its messages spell recursive types differently in each run, and quote line numbers of other files. Neither is a new error. */
    luau(root) {
        const { stdout, stderr } = output(
            tool("luau", "luau-lsp"),
            [
                "analyze",
                "--platform=standard",
                ...["src", "test", "tests", "bench"].filter((dir) => existsSync(join(root, dir))),
            ],
            root,
        );
        return [...(stdout + stderr).matchAll(/^(\S[^(\n]*)\((\d+),\d+\): ((?:Type|Syntax)Error: .*)$/gm)].map(
            ([, file, line, message]) =>
                `${file}:${line}\t${message
                    .replace(/ where t\d+ = .*/s, "")
                    .replace(/\bt\d+\b/g, "t")
                    .replace(/:\d+:/g, ":")}`,
        );
    },
};
