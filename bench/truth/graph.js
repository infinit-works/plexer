/**
 * Rebuilds the frozen answers of the graph suite: node bench/truth/graph.js [--reuse-index] [project...]
 *
 * Needs the network and the compiler tools listed in bench/README.md. Everyday benchmark runs read the result from
 * bench/truth/data and need neither.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { CACHE, checkout, CORPUS, pinnedCommit } from "../corpus.js";
import { luauAnswers } from "./luau.js";
import { answersFromScip, rustScopes } from "./scip.js";
import { typescriptScopes } from "./scopes-ts.js";

const SCIP_TOOLS = join(CACHE, "tools", "scip");
const bin = (name) => join(SCIP_TOOLS, "node_modules", ".bin", name);
const here = (name) => fileURLToPath(new URL(name, import.meta.url));

function run(command, args, options = {}) {
    return execFileSync(command, args, {
        encoding: "utf8",
        maxBuffer: 1 << 28,
        stdio: ["pipe", "pipe", "pipe"],
        ...options,
    });
}

const tracked = (root, pattern) =>
    run("git", ["ls-files"], { cwd: root })
        .split("\n")
        .filter((file) => pattern.test(file) && existsSync(join(root, file)));

/** Installs a project's dependencies without running their scripts. */
export const INSTALL = {
    typescript(root) {
        if (existsSync(join(root, "pnpm-lock.yaml"))) {
            // zod names a package manager that is not on npm. pnpm reads its lock file once the workspace is declared its way.
            // It also lists one package under two names, which pnpm takes for a mix-up in its store. Checksums are still verified.
            const workspace = join(root, "pnpm-workspace.yaml"),
                { workspaces } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
            if (workspaces && !existsSync(workspace))
                writeFileSync(workspace, `packages: ${JSON.stringify(workspaces)}\n`);
            run(
                "npx",
                [
                    "--yes",
                    "pnpm@10",
                    "install",
                    "--ignore-scripts",
                    "--no-frozen-lockfile",
                    "--config.package-manager-strict=false",
                    "--config.manage-package-manager-versions=false",
                    "--config.strict-store-pkg-content-check=false",
                ],
                { cwd: root },
            );
        } else
            run(
                "npm",
                ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", "--no-package-lock"],
                { cwd: root },
            );
    },
    python(root) {
        // Editable, so that tests resolve to the project's source and not to an installed copy of it.
        run("uv", ["venv", "-q", ".venv"], { cwd: root });
        run(
            "uv",
            [
                "pip",
                "install",
                "-q",
                "--python",
                ".venv",
                "pip",
                "pytest",
                "trio",
                "python-dotenv",
                "asgiref",
                "--editable",
                ".",
            ],
            { cwd: root },
        );
    },
    go(root) {
        run("go", ["mod", "download"], { cwd: root });
    },
    rust(root) {
        run("cargo", ["fetch", "-q"], { cwd: root });
    },
    luau() {},
};

/** Each writes a compiler index of the checkout. */
const INDEX = {
    typescript(root, index) {
        // The compiler flags of each package decide which files count, so a workspace is indexed package by package.
        const projects = existsSync(join(root, "packages"))
            ? tracked(root, /^packages\/[^/]+\/tsconfig\.json$/).map((file) => join(file, ".."))
            : [];
        run(bin("scip-typescript"), ["index", "--output", index, ...projects], {
            cwd: root,
            env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=6000" },
        });
    },
    python(root, index, name) {
        run(bin("scip-python"), ["index", ".", "--project-name", name, "--project-version", "0", "--output", index], {
            cwd: root,
            env: { ...process.env, PATH: `${join(root, ".venv", "bin")}:${process.env.PATH}` },
        });
    },
    go(root, index) {
        run(join(CACHE, "tools", "go", "scip-go"), ["index", "--output", index, "./..."], { cwd: root });
    },
    rust(root, index) {
        run("rust-analyzer", ["scip", ".", "--output", index], { cwd: root });
    },
};

/** Function and import ranges per file, from each language's own parser. */
const SCOPES = {
    typescript: (root) =>
        typescriptScopes(
            createRequire(join(SCIP_TOOLS, "package.json"))("typescript"),
            root,
            tracked(root, /\.(?:[mc]?[jt]s|[jt]sx)$/),
        ),
    python: (root) =>
        JSON.parse(
            run("python3", ["-I", "-W", "ignore", here("scopes.py"), root], {
                input: tracked(root, /\.pyi?$/).join("\n"),
            }),
        ),
    go: (root) => JSON.parse(run("go", ["run", here("scopes.go"), root], { input: tracked(root, /\.go$/).join("\n") })),
    rust: (root, index) => rustScopes({ index, toolsDir: SCIP_TOOLS, root }),
};

export const answersFile = (name) => here(`data/graph-${name}.json.gz`);

export async function buildAnswers(name, { reuseIndex = false } = {}) {
    const { lang } = CORPUS[name];
    const root = checkout(name, reuseIndex ? "truth-scopes" : "truth"); // the installed checkout also serves the live suite
    if (!reuseIndex) INSTALL[lang](root);
    if (lang === "luau") return luauAnswers(root, tracked(root, /\.luau?$/));
    const index = join(CACHE, "truth", `${name}.scip`);
    mkdirSync(join(CACHE, "truth"), { recursive: true });
    if (!reuseIndex) INDEX[lang](root, index, name);
    return answersFromScip({ index, toolsDir: SCIP_TOOLS, root, scopes: await SCOPES[lang](root, index) });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const reuseIndex = process.argv.includes("--reuse-index"),
        chosen = process.argv.slice(2).filter((arg) => arg !== "--reuse-index");
    for (const name of chosen.length ? chosen : Object.keys(CORPUS)) {
        const started = Date.now();
        const answers = { project: name, commit: pinnedCommit(name), ...(await buildAnswers(name, { reuseIndex })) };
        const bytes = gzipSync(JSON.stringify(answers), { level: 9 });
        writeFileSync(answersFile(name), bytes);
        console.log(
            `${name}: ${answers.definitions.length} definitions, ${answers.refs.length / 4} uses, ${answers.files.length} files, ${Math.round(bytes.length / 1024)} KB, ${Math.round((Date.now() - started) / 1000)}s`,
        );
    }
}
