/** How to test, build and check a project, from its own files. */
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { resolveBinary } from "../util/binary.js";
import { isWithinRoot, readJson, tryReadFileSync } from "../util/fs.js";
import { toPosixPath } from "../util/paths.js";

const NPM_SCRIPTS = ["build", "lint", "typecheck", "check"];
const NO_TEST_SCRIPT = /no test specified|^\s*echo\b/i;
const PYTHON_TOOLS = { test: ["pytest", ""], lint: ["ruff", " check"], typecheck: ["mypy", ""] };

function npmCommands(root) {
    const scripts = readJson(join(root, "package.json"))?.scripts ?? {};
    const hasTests = scripts.test && !NO_TEST_SCRIPT.test(scripts.test);
    return {
        ...(hasTests ? { test: "npm test" } : {}),
        ...Object.fromEntries(NPM_SCRIPTS.filter((name) => scripts[name]).map((name) => [name, `npm run ${name}`])),
    };
}

/** A tool counts when `pyproject.toml` configures it or depends on it. */
function pythonCommands(root) {
    const text = existsSync(join(root, "pyproject.toml"))
            ? (tryReadFileSync(join(root, "pyproject.toml"), "utf8") ?? "")
            : "",
        commands = {};
    for (const [kind, [tool, args]] of Object.entries(PYTHON_TOOLS)) {
        if (!new RegExp(`^\\s*(?:\\[tool\\.)?${tool}\\b|["']${tool}\\b`, "m").test(text)) continue;
        const found = resolveBinary(tool, { absRoot: root, checkVenvBin: true }),
            isLocal = found && isWithinRoot(found, root);
        commands[kind] = (isLocal ? toPosixPath(relative(root, found)) : tool) + args;
    }
    return commands;
}

/** @returns {{ test?: string, build?: string, lint?: string, typecheck?: string, check?: string }} */
export function projectCommands(root) {
    return {
        ...(existsSync(join(root, "Cargo.toml")) ? { test: "cargo test", build: "cargo build" } : {}),
        ...(existsSync(join(root, "go.mod")) ? { test: "go test ./...", build: "go build ./..." } : {}),
        ...pythonCommands(root),
        ...npmCommands(root),
    };
}
