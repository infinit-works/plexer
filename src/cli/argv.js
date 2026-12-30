/**
 * The commands and options of the CLI, their help, and the parser that reads them.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { replacedCommand } from "../util/replaced.js";
import { truncateFenceSafeBytes } from "../util/truncate.js";

/** Applies clean line and UTF-8 byte caps to non-JSON CLI text output. */
export function capCliTextOutput(text, { maxLines, maxBytes } = {}) {
    let out = String(text ?? "");
    if (!out) return out;
    const hadNl = out.endsWith("\n");
    if (Number.isInteger(maxLines) && maxLines >= 1) {
        const lines = (hadNl ? out.slice(0, -1) : out).split("\n");
        if (lines.length > maxLines) {
            if (maxLines === 1) {
                out = lines[0];
            } else {
                const kept = lines.slice(0, maxLines - 1);
                out = `${kept.join("\n")}\n… (+${lines.length - kept.length} more lines)`;
            }
            if (hadNl) out += "\n";
        }
    }
    if (Number.isInteger(maxBytes) && maxBytes >= 1 && Buffer.byteLength(out, "utf8") > maxBytes) {
        const bodyLimit = hadNl && maxBytes > 1 ? maxBytes - 1 : maxBytes;
        const cut = truncateFenceSafeBytes(hadNl ? out.slice(0, -1) : out, bodyLimit, {
            footer: "… [truncated]",
        });
        out = hadNl && maxBytes > 1 ? `${cut}\n` : cut;
    }
    return out;
}

/** Captures stdout written during an external CLI runner invocation (both captured and live modes). */
export async function captureExternalStdout(ctx, fn) {
    let captured = "";
    const prevIoOut = ctx.io.writeOut;
    let prevProcOut = null;
    if (ctx.io.isCaptured) {
        ctx.io.writeOut = (s) => {
            captured += String(s ?? "");
        };
    } else {
        prevProcOut = process.stdout.write;
        process.stdout.write = (chunk, enc, cb) => {
            captured += Buffer.isBuffer(chunk)
                ? chunk.toString(typeof enc === "string" ? enc : "utf8")
                : String(chunk ?? "");
            if (typeof enc === "function") enc();
            else if (typeof cb === "function") cb();
            return true;
        };
    }
    try {
        await ctx.runExternal(fn);
    } finally {
        ctx.io.writeOut = prevIoOut;
        if (prevProcOut !== null) process.stdout.write = prevProcOut;
    }
    return captured;
}

const b = (key, long, desc, extra = {}) => ({ key, long, type: "bool", ...extra, desc });
const bf = (key, long, desc, extra = {}) => b(key, long, desc, { default: false, ...extra });
const nb = (key, long, desc, def = true) => ({
    key,
    long,
    negates: true,
    type: "bool",
    ...(def !== undefined ? { default: def } : {}),
    desc,
});
const s = (key, long, desc, extra = {}) => ({ key, long, type: "string", ...extra, desc });
const v = (key, long, desc, extra = {}) => ({ key, long, type: "variadic", ...extra, desc });
const r = (key, long, desc, extra = {}) => ({ key, long, type: "repeatable", ...extra, desc });
const pos = (name, extra = {}) => ({ name, ...extra });
const pair = (key, on, off, onDesc, offDesc, def = true) => [b(key, on, onDesc), nb(key, off, offDesc, def)];

const OPT_JSON = bf("json", "--json", "print JSON");
const OPT_IN = v("in", "--in", "only paths under these folders");
const OPT_DRY_RUN = bf("dryRun", "--dry-run", "show the changes without writing them");
const OPT_REFRESH = pair(
    "refresh",
    "--refresh",
    "--no-refresh",
    "check for changed files first",
    "answer from the index as it is",
);
const OPT_FULL = [bf("full", "--full", "do not shorten the output"), b("full", "--raw", "same as --full")];
const OPT_SOURCE = [
    b("source", "--source", "show source lines (default)", { default: true }),
    nb("source", "--no-source", "show places only", undefined),
];
const OPT_EXT = v("extensions", "--extensions", "only files with these extensions", { short: "-e" });
const OPT_SETUP_COMMON = [
    v("agents", "--agents", "only these agents"),
    nb("bin", "--no-bin", "do not link ~/.local/bin/plexer"),
    nb("skills", "--no-skills", "no skills"),
    b("mcp", "--mcp", "also connect over MCP"),
    nb("mcp", "--no-mcp", "do not connect over MCP", undefined),
    nb("hooks", "--no-hooks", "no hooks"),
    OPT_DRY_RUN,
];
const cmd = (name, description, positionals, options, extra = {}) => ({
    name,
    description,
    positionals,
    options,
    ...extra,
});

const COMMAND_SPECS = [
    cmd("version", "Print the version", [], []),
    cmd(
        "build",
        "Index a repository. Other commands update the index themselves",
        [pos("dir", { optional: true, default: "." })],
        [
            OPT_EXT,
            ...pair(
                "reuse",
                "--reuse",
                "--no-reuse",
                "reuse what is known about unchanged files (default)",
                "read every file again",
            ),
            ...pair(
                "followSubmodules",
                "--follow-submodules",
                "--no-follow-submodules",
                "include Git submodules",
                "exclude them (default)",
                undefined,
            ),
            ...pair(
                "followNestedRepos",
                "--follow-nested-repos",
                "--no-follow-nested-repos",
                "include Git clones inside the repository",
                "exclude them (default)",
                undefined,
            ),
            r("includeDir", "--include-dir", "index a folder that is skipped by default", { default: [] }),
            r("onlyDir", "--only-dir", "index only this folder", { default: [] }),
            bf("cards", "--cards", "also write a Markdown file for each source file"),
            bf("exportWiring", "--export-wiring", "also write the graph as .graph/wiring.json"),
            nb("gitignore", "--no-gitignore", "do not hide plexer/ from Git (in .git/info/exclude)"),
            nb("ignore", "--no-ignore", "skip writing .ignore"),
        ],
        { aliases: ["index", "sync"] },
    ),
    cmd(
        "check",
        "Fail when the index is out of date (for CI)",
        [pos("dir", { optional: true })],
        [OPT_EXT, bf("strict", "--strict", "also fail when a repository of the workspace has no index"), OPT_JSON],
    ),
    cmd(
        "read",
        "Print symbols or lines: file:symbol, file:L10-L40, or a whole file",
        [pos("spans", { variadic: true, required: true })],
        [
            ...OPT_FULL,
            bf("dedup", "--dedup", "stub unchanged previously seen spans in this session"),
            bf("fold", "--fold", "fold everything but the symbols in --focus"),
            bf("skeleton", "--skeleton", "signatures only"),
            bf("callers", "--callers", "also list callers in other files"),
            bf("hashes", "--hashes", "start each line with a short hash that `patch` can check"),
            bf("compactHashes", "--compact-hashes", "start each line with a compact 2-char hash", { hidden: true }),
            r("focus", "--focus", "symbols to show in full with --fold", {
                short: "-f",
                default: [],
            }),
            r("lines", "--lines", "line ranges to show in full with --fold", { short: "-l", default: [] }),
            s("start", "--start", "first line to print (alias for --lines)"),
            s("end", "--end", "last line to print (alias for --lines)"),
            s("query", "--query", "find a JSON key or pattern in a saved log"),
            s("section", "--section", "print one Markdown section of a saved log"),
            s("limit", "--limit", "most lines for each place", { short: "-n" }),
            s("maxLines", "--max-lines", "same as --limit"),
            s("maxBytes", "--max-bytes", "most bytes to print"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["view", "skeleton"] },
    ),
    cmd(
        "batch",
        'Run several commands in one call: batch "read a.js:run" "callers run"',
        [pos("payload", { variadic: true, optional: true })],
        [
            bf("stdin", "--stdin", "read the commands, or JSON, from stdin"),
            s("maxBytes", "--max-bytes", "most bytes to print, shared fairly (default 8800)"),
            s("maxLines", "--max-lines", "most lines for each `read`"),
            bf("full", "--full", "do not shorten `read`"),
            bf("compactHashes", "--compact-hashes", "pass compact hashes to read ops", { hidden: true }),
            ...["read", "view", "grep", "callers", "blast"].map((k) =>
                r(k, `--${k}`, `add one ${k}`, { default: [], noSplitCommas: true }),
            ),
            r("files", "--files", "files or places to read", {
                default: [],
                noSplitCommas: true,
            }),
            OPT_JSON,
        ],
        { aliases: ["_batch"] },
    ),
    cmd(
        "patch",
        "Replace a symbol or lines. Refuses code that does not parse",
        [pos("target", { optional: true })],
        [
            s("body", "--body", "the new source", { short: "-b" }),
            s("bodyFile", "--body-file", "read the new source from a file"),
            s("batch", "--batch", "several edits as JSON: [{target, body}]"),
            bf("stdin", "--stdin", "read the new source, or JSON edits, from stdin"),
            s("mode", "--mode", "replace (default), insert-before, insert-after or delete"),
            bf("insertBefore", "--insert-before", "insert before the target"),
            bf("insertAfter", "--insert-after", "insert after the target"),
            bf("delete", "--delete", "delete the target"),
            bf("lsp", "--lsp", "ask a language server for new errors"),
            bf("strictLsp", "--strict-lsp", "undo when a language server finds new errors"),
            bf("test", "--test", "then run the tests that the change reaches"),
            bf("rollbackOnFail", "--rollback-on-fail", "undo when --test fails"),
            bf("apply", "--apply", "write the change (default)"),
            OPT_DRY_RUN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["edit"] },
    ),
    cmd(
        "rename",
        "Rename a symbol and its uses in every file",
        [pos("oldName", { required: true }), pos("newName", { required: true })],
        [
            OPT_IN,
            ...pair(
                "lsp",
                "--lsp",
                "--no-lsp",
                "also ask a language server",
                "do not ask a language server",
                undefined,
            ),
            bf("apply", "--apply", "write the change (default)"),
            bf("test", "--test", "then run the tests that the change reaches"),
            bf("rollbackOnFail", "--rollback-on-fail", "undo when --test fails"),
            OPT_DRY_RUN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "move",
        "Move a file or folder and fix imports and links to it",
        [pos("src", { required: true }), pos("dst", { required: true })],
        [
            bf("apply", "--apply", "write the change (default)"),
            bf("test", "--test", "then run the tests that the change reaches"),
            OPT_DRY_RUN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "callers",
        "Who uses a symbol, with the lines. callees: what it uses",
        [pos("symbols", { variadic: true, required: true })],
        [
            s("direction", "--direction", "in (who uses it, default) or out (what it uses)"),
            s("depth", "--depth", "steps to follow, or all (default 1)", { short: "-d" }),
            s("limit", "--limit", "most results for each symbol", { short: "-n" }),
            s("maxLines", "--max-lines", "most lines to print"),
            s("maxBytes", "--max-bytes", "most bytes to print"),
            ...OPT_SOURCE,
            ...OPT_FULL,
            bf("links", "--links", "also list docs, settings and workflows that name it"),
            OPT_IN,
            s("confidence", "--confidence", "all: include calls that may go through an interface"),
            bf("all", "--all", "same as --confidence all"),
            ...pair(
                "lsp",
                "--lsp",
                "--no-lsp",
                "also ask a language server",
                "do not ask a language server",
                undefined,
            ),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["callees", "impact"] },
    ),
    cmd(
        "blast",
        "What a change broke, who uses what it changed, and the tests that reach it",
        [pos("targets", { variadic: true, optional: true })],
        [
            s("file", "--file", "the changes in one file"),
            {
                key: "diff",
                long: "--diff",
                type: "optionalString",
                desc: "the changes in the working tree, or since a ref. Nothing changed: the last commit",
            },
            s("base", "--base", "compare with where this branch left the ref"),
            s("depth", "--depth", "steps to follow, or all (default 2)", { short: "-d" }),
            s("limit", "--limit", "most callers, tests and linked files (default 10)", { short: "-n" }),
            s("maxLines", "--max-lines", "most lines to print"),
            s("maxBytes", "--max-bytes", "most bytes to print"),
            s("format", "--format", "text (default), markdown, mermaid or json"),
            bf("markdown", "--markdown", "same as --format markdown"),
            bf("mermaid", "--mermaid", "same as --format mermaid"),
            OPT_JSON,
            s("exportViz", "--export-viz", "also write an interactive page to this folder"),
            s("title", "--title", "subtitle of the page"),
            ...pair(
                "lsp",
                "--lsp",
                "--no-lsp",
                "also ask a language server",
                "do not ask a language server",
                undefined,
            ),
            ...pair("owners", "--owners", "--no-owners", "suggest reviewers from the Git history", "no reviewers"),
            v("prAuthor", "--pr-author", "people to leave out of the reviewers", { default: [] }),
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "diff",
        "Changed symbols and signatures instead of changed lines",
        [pos("dir", { optional: true })],
        [
            s("base", "--base", "compare with where this branch left the ref"),
            s("depth", "--depth", "steps to follow to callers (default 1)", { short: "-d" }),
            s("cwd", "--cwd", "working directory"),
            s("maxLines", "--max-lines", "most lines to print"),
            s("maxBytes", "--max-bytes", "most bytes to print (default 6000)"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "test",
        "Run coupled or targeted tests with compressed output (pass runner flags after --)",
        [pos("targets", { variadic: true, optional: true })],
        [
            s("base", "--base", "compare with where this branch left the ref"),
            bf("all", "--all", "run every test"),
            bf("strict", "--strict", "exit with 2 when no test reaches the change"),
            s("filter", "--filter", "filter tests by expression (forwarded to runner)", { short: "-k" }),
            s("grep", "--grep", "filter tests by name pattern", { short: "-g" }),
            s("goRun", "-run", "filter Go tests by regex"),
            s("testNamePattern", "--test-name-pattern", "filter tests by name pattern", { short: "-t" }),
            bf("verbose", "--verbose", "verbose runner output", { short: "-v" }),
            bf("bail", "--bail", "stop after first failure", { short: "-x" }),
            OPT_DRY_RUN,
            s("cwd", "--cwd", "working directory"),
            s("maxLines", "--max-lines", "most lines to print"),
            s("maxBytes", "--max-bytes", "most bytes to print (default 6000)"),
            s("timeout", "--timeout", "most milliseconds to wait (default 60000)"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { splitAfterDoubleDash: true },
    ),
    cmd(
        "explore",
        "Start here. How something works, how X reaches Y, or all about one symbol",
        [pos("query", { variadic: true, optional: true })],
        [
            OPT_IN,
            bf("flow", "--flow", "trace callers and callees through a symbol"),
            s("budget", "--budget", "most bytes to print (default 8000)"),
            s("maxBytes", "--max-bytes", "same as --budget"),
            s("maxLines", "--max-lines", "most lines to print"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "diag",
        "Type errors from a language server or compiler",
        [pos("file", { optional: true })],
        [
            ...pair("lsp", "--lsp", "--no-lsp", "use a language server (default)", "use the compiler"),
            s("cwd", "--cwd", "working directory"),
            s("timeout", "--timeout", "most milliseconds to wait (default 15000)"),
            s("maxItems", "--max-items", "most errors to print (default 25)"),
            s("maxLines", "--max-lines", "most lines to print"),
            s("maxBytes", "--max-bytes", "most bytes to print (default 4000)"),
            OPT_JSON,
        ],
    ),
    cmd(
        "refactor",
        "change-signature, extract, prune-dead or split-file. Previews unless you add --apply",
        [pos("op", { required: true }), pos("target", { optional: true }), pos("extra", { optional: true })],
        [
            bf("apply", "--apply", "write the change (default: only show it)"),
            OPT_DRY_RUN,
            bf("test", "--test", "then run the tests that the change reaches"),
            bf("rollbackOnFail", "--rollback-on-fail", "undo when --test fails"),
            r("addParam", "--add-param", "parameter to add, such as 'opts = {}'", { noSplitCommas: true }),
            r("passArg", "--pass-arg", "what callers pass for the added parameter", {
                noSplitCommas: true,
            }),
            r("removeParam", "--remove-param", "parameter to remove, by name or position from 0"),
            s("reorder", "--reorder", "new order of the parameters, such as 'b,a'"),
            r("renameParam", "--rename-param", "parameter to rename, as old:new"),
            s("symbols", "--symbols", "symbols that split-file moves (JavaScript, TypeScript and Python)"),
            s("to", "--to", "file that split-file moves them to"),
            bf("byCluster", "--by-cluster", "let split-file choose symbols that belong together"),
            bf("strict", "--strict", "fail when --test finds no test to run"),
            bf("testAll", "--test-all", "with --test, run every test"),
            s("timeoutMs", "--timeout-ms", "most milliseconds to wait for --test"),
            s("maxBytes", "--max-bytes", "most bytes to print"),
            bf("overwrite", "--overwrite", "let split-file replace an existing file"),
            s("maxIterations", "--max-iterations", "most rounds of prune-dead"),
            OPT_IN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "grep",
        "Search text, grouped by the function around each match",
        [pos("patterns", { variadic: true, required: true })],
        [
            bf("ignoreCase", "--ignore-case", "ignore upper and lower case", { short: "-i" }),
            bf("fixed", "--fixed", "plain text instead of a pattern", { short: "-F" }),
            bf("extendedRegexp", "--extended-regexp", "extended pattern (always on)", {
                short: "-E",
            }),
            bf("lineNumber", "--line-number", "line numbers (always on)", {
                short: "-n",
            }),
            r("regexp", "--regexp", "a pattern. Can be repeated", {
                short: "-e",
                noSplitCommas: true,
            }),
            bf("wordRegexp", "--word-regexp", "whole words only", { short: "-w" }),
            bf("filesWithMatches", "--files-with-matches", "only the names of files", { short: "-l" }),
            bf("count", "--count", "only the number of matches in each file", { short: "-c" }),
            s("maxCount", "--max-count", "most matches in each file", { short: "-m" }),
            s("afterContext", "--after-context", "lines after each match", { short: "-A" }),
            s("beforeContext", "--before-context", "lines before each match", { short: "-B" }),
            s("context", "--context", "lines around each match", { short: "-C" }),
            r("ext", "--ext", "only these extensions, such as .ts,.luau"),
            r("glob", "--glob", "only files matching this glob pattern", { short: "-g", noSplitCommas: true }),
            v("path", "--path", "same as --in"),
            s("maxLines", "--max-lines", "most lines to print"),
            s("maxBytes", "--max-bytes", "most bytes to print"),
            ...OPT_SOURCE,
            ...OPT_FULL,
            OPT_IN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["search"], allowDashPositionals: true },
    ),
    cmd(
        "map",
        "Folders, most used symbols, and how to test, build and lint",
        [pos("pathOrDir", { optional: true })],
        [
            OPT_IN,
            s("maxDirs", "--max-dirs", "most folders to list (default 16)"),
            s("limit", "--limit", "same as --max-dirs", { short: "-n" }),
            s("maxLines", "--max-lines", "same as --max-dirs"),
            s("maxBytes", "--max-bytes", "most bytes to print"),
            s("depth", "--depth", "depth of the folders to list"),
            bf("clusters", "--clusters", "also group files that use each other"),
            bf("churn", "--churn", "also list the files that change most often"),
            s("since", "--since", "start of the history for --churn"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["tree", "ls", "files", "overview"] },
    ),
    cmd(
        "status",
        "Is the index current, what is in it, and is the background service running",
        [pos("dir", { optional: true })],
        [
            bf("friction", "--friction", "show recent failed commands and hooks"),
            s("limit", "--limit", "most events to list (default 20)", { short: "-n" }),
            s("kind", "--kind", "only this kind of event"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "viz",
        "Open the interactive map of the code in a browser",
        [pos("dir", { optional: true })],
        [
            s("port", "--port", "port (default 4400)", { short: "-p", default: "4400" }),
            ...pair("open", "--open", "--no-open", "open a browser (default)", "do not open a browser"),
            s("export", "--export", "write a page that works on its own to this folder"),
            s("title", "--title", "subtitle of the page"),
            s("tabs", "--tabs", "tabs to show"),
        ],
    ),
    cmd(
        "mcp",
        "Serve these tools over MCP (stdio)",
        [pos("dir", { optional: true })],
        [
            b("codeMode", "--code-mode", "two tools that take several requests at once (default)", { default: true }),
            bf("legacyTools", "--legacy-tools", "one tool for each command"),
        ],
    ),
    cmd(
        "health",
        "Dead code, copies, tangled folders and likely bugs",
        [pos("args", { variadic: true, optional: true })],
        [],
        { rawPassthrough: true },
    ),
    cmd(
        "init",
        "Index a repository and connect the coding agents found here",
        [pos("dir", { optional: true, default: "." })],
        [
            b("global", "--global", "only set up this user account", { short: "-g" }),
            nb("global", "--no-global", "only set up this repository"),
            nb("build", "--no-build", "do not index"),
            bf("allAgents", "--all-agents", "set up every agent, installed or not"),
            bf("listAgents", "--list-agents", "list the agents"),
            nb("statusline", "--no-statusline", "no status line in Claude Code"),
            ...OPT_SETUP_COMMON,
        ],
    ),
    cmd(
        "setup",
        "Repair the connection to coding agents after an upgrade",
        [],
        [
            ...OPT_SETUP_COMMON,
            bf("check", "--check", "only report whether Codex, Antigravity, Claude Code and Gemini CLI are set up"),
            OPT_JSON,
        ],
    ),
    cmd(
        "uninstall",
        "Remove what Plexer wrote here and in the settings of the agents",
        [pos("dir", { optional: true, default: "." })],
        [
            bf("yes", "--yes", "remove the files. Without it they are only listed", { short: "-y" }),
            OPT_DRY_RUN,
            bf("keepCache", "--keep-cache", "keep the index"),
            nb("global", "--no-global", "leave files outside this repository"),
            OPT_JSON,
        ],
        { aliases: ["retract"] },
    ),
    cmd(
        "exec",
        "Run a command and shorten what it prints",
        [pos("cmd", { variadic: true, optional: true })],
        [
            bf("raw", "--raw", "do not shorten the output"),
            ...pair("cache", "--cache", "--no-cache", "reuse a recent result (default)", "run it again"),
            s("cwd", "--cwd", "working directory for the command"),
            s("maxLines", "--max-lines", "most lines to print"),
            s("maxBytes", "--max-bytes", "most bytes to print"),
            s("sh", "--sh", "command for the shell"),
            s("b64", "--b64", "command for the shell, in base64"),
        ],
        { passThrough: true },
    ),
    cmd(
        "config",
        "Show or change the settings: get <key>, set <key> <value>, reset",
        [
            pos("action", { optional: true, default: "get" }),
            pos("key", { optional: true }),
            pos("value", { optional: true }),
        ],
        [bf("global", "--global", "for all repositories (~/.config/plexer/config.json)", { short: "-g" }), OPT_JSON],
        {
            more: [
                "Settings:",
                "  execCompress         shorten long output of tests, builds and Git (true)",
                "  execMaxBytes         most bytes of such output (6000)",
                "  execCache            answer a repeated read-only command from the last result (true)",
                "  execCacheTtlMs       how long that result counts, in milliseconds (60000)",
                "  syntaxGuard          say when an edit leaves code that does not parse (true)",
                "  terse                ask the agent to keep its texts short (false)",
                "  qualityProfile       how much hooks add: compact, default, high or auto, which follows the model (auto)",
                "  extraTestRunners     more commands whose output is that of tests, separated by commas",
            ],
        },
    ),
    cmd(
        "gc",
        "Prune orphaned git worktree caches, checkpoint WAL files, and enforce CAS caps",
        [pos("dir", { optional: true, default: "." })],
        [
            OPT_DRY_RUN,
            ...pair(
                "cas",
                "--cas",
                "--no-cas",
                "also prune ast-cas and health-cas caches (default)",
                "skip global CAS",
            ),
            ...pair(
                "worktrees",
                "--worktrees",
                "--no-worktrees",
                "prune orphaned worktree caches (default)",
                "skip worktree pruning",
            ),
            OPT_JSON,
        ],
        { dispatchCommand: "build" },
    ),
    cmd(
        "learn",
        "Keep notes about a file or symbol for later sessions",
        [pos("action", { optional: true, default: "list" }), pos("args", { variadic: true, optional: true })],
        [
            s("file", "--file", "file or folder that the note is about"),
            s("scope", "--scope", "same as --file"),
            s("symbol", "--symbol", "symbol that the note is about"),
            s("kind", "--kind", "invariant, pitfall, decision or note (default)", { default: "note" }),
            s("limit", "--limit", "most notes to list (default 50)", { short: "-n" }),
            OPT_JSON,
        ],
    ),
];

const COMMAND_GROUPS = [
    ["Find code", ["explore", "read", "grep", "callers", "map", "batch"]],
    ["Check a change", ["blast", "diff", "test", "diag", "exec", "health"]],
    ["Change code", ["patch", "rename", "move", "refactor"]],
    ["Set up", ["init", "setup", "config", "status", "build", "check", "gc", "uninstall"]],
];
/** What the value of an option is called in its help. */
const VALUE_NAMES = {
    ...Object.fromEntries(
        ["limit", "depth", "maxBytes", "maxLines", "maxDirs", "maxItems", "maxCount", "maxIterations", "budget", "port"]
            .concat(["start", "end", "timeout", "timeoutMs", "context", "afterContext", "beforeContext"])
            .map((key) => [key, "n"]),
    ),
    ...Object.fromEntries(
        [
            "in",
            "path",
            "file",
            "scope",
            "to",
            "cwd",
            "bodyFile",
            "includeDir",
            "onlyDir",
            "files",
            "exportViz",
            "export",
        ].map((key) => [key, "path"]),
    ),
    ...{ base: "ref", diff: "ref", symbol: "name", symbols: "names", focus: "names", agents: "names", batch: "json" },
    ...{ body: "source", regexp: "pattern", since: "date", title: "text" },
};
const COMMAND_BY_NAME = new Map();
for (const spec of COMMAND_SPECS) {
    COMMAND_BY_NAME.set(spec.name, spec);
    for (const alias of spec.aliases ?? []) COMMAND_BY_NAME.set(alias, spec);
}

function buildOptionLookup(spec) {
    const byLong = new Map(),
        byShort = new Map();
    for (const opt of spec.options) {
        if (opt.long) byLong.set(opt.long, opt);
        if (opt.short) byShort.set(opt.short, opt);
    }
    return { byLong, byShort };
}

function buildDefaultOpts(spec) {
    const opts = {};
    for (const opt of spec.options) {
        if (opt.default !== undefined && opts[opt.key] === undefined) {
            opts[opt.key] = Array.isArray(opt.default) ? [...opt.default] : opt.default;
        }
    }
    return opts;
}

function isLikelyPathToken(tok, cwd) {
    if (!tok || tok.startsWith("-")) return false;
    if (tok.includes("/") || tok.includes("\\") || /\.[a-z0-9]{1,8}$/i.test(tok)) return true;
    try {
        return existsSync(resolve(cwd || process.cwd(), tok));
    } catch {
        return false;
    }
}

function isDirectoryOrPathToken(tok, cwd) {
    if (!tok || tok.startsWith("-")) return false;
    if (tok === "." || tok === ".." || tok.includes("/") || tok.includes("\\")) return true;
    try {
        const full = resolve(cwd || process.cwd(), tok);
        return existsSync(full) && statSync(full).isDirectory();
    } catch (err) {
        if (!err || typeof err !== "object" || !("code" in err)) throw err;
        return false;
    }
}

function pushRepeatableValues(opts, key, rawVal, splitCommas = true) {
    const existing = Array.isArray(opts[key]) ? opts[key] : opts[key] ? [opts[key]] : [];
    const parts = splitCommas
        ? String(rawVal)
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
        : [String(rawVal)];
    for (const p of parts) if (!splitCommas || !existing.includes(p)) existing.push(p);
    opts[key] = existing;
}

function parseGlobalOptionAt(args, i, globalOpts) {
    const tok = args[i];
    if (tok === "--no-daemon") {
        globalOpts.daemon = false;
        return i + 1;
    }
    if (tok === "--daemon") {
        globalOpts.daemon = true;
        return i + 1;
    }
    for (const [flag, key] of [
        ["--dir", "dir"],
        ["--session", "session"],
    ]) {
        if (tok === flag || tok.startsWith(`${flag}=`)) {
            const eq = tok.indexOf("=");
            const val = eq > 0 ? tok.slice(eq + 1) : i + 1 < args.length ? args[i + 1] : undefined;
            if (val === undefined) return { error: `option '${tok}' requires a value` };
            if (key === "dir" && !val.trim()) return { error: "option '--dir' requires a non-empty value" };
            globalOpts[key] = val;
            return eq > 0 ? i + 1 : i + 2;
        }
    }
    return null;
}

function formatRootHelp(version = "") {
    const grouped = new Set(COMMAND_GROUPS.flatMap(([, names]) => names));
    const others = COMMAND_SPECS.map((spec) => spec.name).filter((name) => !grouped.has(name));
    return `${[
        `Plexer ${version}: a map of your code for coding agents. Runs on this computer only.`,
        "",
        "Usage: plexer <command> [options]",
        ...[...COMMAND_GROUPS, ["More", others]].flatMap(([title, names]) => [
            "",
            `${title}:`,
            ...names.map((name) => `  ${name.padEnd(11)}${COMMAND_BY_NAME.get(name).description}`),
        ]),
        "",
        "Options for every command:",
        "  --dir <path>    folder of the index (default: <repository>/plexer)",
        "  --session <id>  leave out source that this session has already seen",
        "  --no-daemon     do not use the background service",
        "  -h, --help      help for a command, such as plexer read --help",
        "  -v, --version   print the version",
    ].join("\n")}\n`;
}

function formatCommandHelp(spec) {
    const posStr = (spec.positionals ?? [])
        .map((p) =>
            p.variadic
                ? p.optional
                    ? `[${p.name}...]`
                    : `<${p.name}...>`
                : p.optional
                  ? `[${p.name}]`
                  : `<${p.name}>`,
        )
        .join(" ");
    const aliases = (spec.aliases ?? []).filter((name) => !name.startsWith("_"));
    const seen = new Set(),
        optLines = [];
    for (const opt of spec.options) {
        const value = VALUE_NAMES[opt.key] ?? "value";
        const shown =
            opt.type === "bool"
                ? opt.long
                : `${opt.long} ${opt.type === "optionalString" ? `[${value}]` : `<${value}>`}`;
        const label = opt.short ? `${opt.short}, ${shown}` : `    ${shown}`;
        // `--no-open` says enough when opening is the default.
        if (opt.hidden || seen.has(opt.long) || (opt.type === "bool" && /\((?:default|always on)\)$/.test(opt.desc)))
            continue;
        seen.add(opt.long);
        optLines.push(`  ${label.padEnd(30)} ${opt.desc}`);
    }
    return `${[
        `Usage: plexer ${spec.name}${posStr ? ` ${posStr}` : ""} [options]${spec.splitAfterDoubleDash ? " [-- <runner-args...>]" : ""}`,
        ...(aliases.length ? [`Also:  ${aliases.join(", ")}`] : []),
        "",
        `${spec.description}.`,
        "",
        "Options:",
        ...optLines,
        ...(spec.more ? ["", ...spec.more] : []),
    ].join("\n")}\n`;
}

function applyLongOrShortOption(opt, rawInlineVal, ctx) {
    const { args, i, state, spec, cwd } = ctx;
    const { opts, explicitOpts, positionals } = state;
    explicitOpts.add(opt.key);
    if (opt.type === "bool") {
        opts[opt.key] = !opt.negates;
        return i + 1;
    }
    if (opt.type === "optionalString") {
        if (rawInlineVal !== null) {
            opts[opt.key] = rawInlineVal;
            return i + 1;
        }
        const nextTok = args[i + 1];
        if (nextTok !== undefined && !nextTok.startsWith("-")) {
            opts[opt.key] = nextTok;
            return i + 2;
        }
        opts[opt.key] = true;
        return i + 1;
    }
    let val = rawInlineVal,
        nextIdx = i + 1;
    if (val === null) {
        if (nextIdx >= args.length) return { error: `option '${opt.long}' requires a value` };
        val = args[nextIdx++];
    }
    if (opt.type === "string") {
        opts[opt.key] = val;
        return nextIdx;
    }
    const splitCommas = opt.noSplitCommas ? false : opt.key !== "extensions";
    pushRepeatableValues(opts, opt.key, val, splitCommas);
    if (opt.type === "variadic" && rawInlineVal === null) {
        const hasGrepRegexp = spec.name === "grep" && Array.isArray(opts.regexp) && opts.regexp.length > 0;
        const neededReqPos = Math.max(
            0,
            (spec.positionals ?? []).filter((p) => p.required && !hasGrepRegexp).length - positionals.length,
        );
        while (nextIdx < args.length) {
            const cand = args[nextIdx];
            if (cand === "--" || cand.startsWith("-")) break;
            if (neededReqPos > 0) {
                let rem = 0;
                for (let j = nextIdx; j < args.length && args[j] !== "--" && !args[j].startsWith("-"); j++) rem++;
                if (rem <= neededReqPos || !isLikelyPathToken(cand, cwd)) break;
            }
            if (opt.key === "extensions" && isDirectoryOrPathToken(cand, cwd)) break;
            pushRepeatableValues(opts, opt.key, cand, splitCommas);
            nextIdx++;
        }
    }
    return nextIdx;
}

function tryConsumeShortClusterOrAttached(tok, ctx) {
    const { lookup, state, i } = ctx;
    if (!tok.startsWith("-") || tok.startsWith("--") || tok.length <= 2) return null;
    const firstOpt = lookup.byShort.get(`-${tok[1]}`);
    if (!firstOpt) return null;
    if (firstOpt.type !== "bool") return applyLongOrShortOption(firstOpt, tok.slice(2), ctx);
    const boolOpts = [];
    for (let k = 1; k < tok.length; k++) {
        const opt = lookup.byShort.get(`-${tok[k]}`);
        if (!opt) return null;
        if (opt.type === "bool") {
            boolOpts.push(opt);
            continue;
        }
        for (const bo of boolOpts) {
            state.explicitOpts.add(bo.key);
            state.opts[bo.key] = !bo.negates;
        }
        const attached = k + 1 < tok.length ? tok.slice(k + 1) : null;
        return applyLongOrShortOption(opt, attached, ctx);
    }
    for (const opt of boolOpts) {
        state.explicitOpts.add(opt.key);
        state.opts[opt.key] = !opt.negates;
    }
    return i + 1;
}

function finalizePositionals(spec, positionals, opts = {}) {
    const defs = spec.positionals ?? [];
    if (defs.length === 0) return { positionals };
    if (!defs.some((d) => d.variadic)) {
        const minReq = defs.filter((d) => d.required).length;
        if (positionals.length < minReq)
            return { error: `missing required argument '${defs[positionals.length].name}'` };
        return { positionals: defs.map((d, idx) => (positionals[idx] !== undefined ? positionals[idx] : d.default)) };
    }
    const reqDef = defs.find((d) => d.required);
    const satisfiedByRegexp = spec.name === "grep" && Array.isArray(opts.regexp) && opts.regexp.length > 0;
    if (reqDef && positionals.length === 0 && !satisfiedByRegexp)
        return { error: `missing required argument '${reqDef.name}'` };
    return { positionals };
}

function parseRawPassthrough(spec, invokedName, restArgs, globalOpts) {
    const forwardedArgs = [];
    let afterDD = false;
    for (let i = 0; i < restArgs.length; ) {
        const tok = restArgs[i];
        if (!afterDD && tok === "--") {
            afterDD = true;
            forwardedArgs.push(tok);
            i++;
            continue;
        }
        const gNext = !afterDD ? parseGlobalOptionAt(restArgs, i, globalOpts) : null;
        if (gNext !== null) {
            if (typeof gNext === "object" && gNext.error)
                return { type: "error", code: 1, message: `✗ ${gNext.error}` };
            i = gNext;
            continue;
        }
        forwardedArgs.push(tok);
        i++;
    }
    return {
        type: "run",
        command: spec.name,
        invokedName,
        globalOpts,
        opts: { json: forwardedArgs.includes("--json") || forwardedArgs.includes("--format=json") },
        positionals: forwardedArgs,
        restArgs: forwardedArgs,
        explicitOpts: new Set(),
    };
}

function hintForSpec(spec) {
    if (spec.name === "refactor") {
        return "\n  hint: plexer refactor change-signature <file:sym|sym> --add-param 'p = v' --pass-arg 'v' --apply | split-file <file> --symbols a,b --to <dst> --apply | prune-dead --apply | extract <file:Lx-Ly> <name> --apply";
    }
    if (spec.name === "move") {
        return "\n  hint: plexer move <src> <dst> [--test] [--dry-run]";
    }
    return "";
}

export function parseCliArgv(rawArgv = process.argv, { cwd = process.cwd(), version = "" } = {}) {
    const args = Array.isArray(rawArgv) ? rawArgv.slice(2).map((x) => String(x ?? "")) : [];
    const globalOpts = { dir: undefined, session: undefined, daemon: true };
    let cmdIdx = -1;
    for (let i = 0; i < args.length; ) {
        const tok = args[i];
        if (tok === "--") {
            if (i + 1 < args.length)
                return { type: "error", code: 1, message: `✗ unexpected '--' before command '${args[i + 1]}'` };
            break;
        }
        if (tok === "-h" || tok === "--help") return { type: "help", command: null, text: formatRootHelp(version) };
        if (tok === "-v" || tok === "-V" || tok === "--version") return { type: "version", version };
        const gNext = parseGlobalOptionAt(args, i, globalOpts);
        if (gNext !== null) {
            if (typeof gNext === "object" && gNext.error)
                return { type: "error", code: 1, message: `✗ ${gNext.error}` };
            i = gNext;
            continue;
        }
        if (tok.startsWith("-")) return { type: "error", code: 1, message: `✗ unknown option '${tok}'` };
        cmdIdx = i;
        break;
    }
    if (cmdIdx === -1) return { type: "help", command: null, text: formatRootHelp(version) };
    const invokedName = args[cmdIdx],
        spec = COMMAND_BY_NAME.get(invokedName);
    if (!spec)
        return {
            type: "error",
            code: 1,
            message: `✗ ${replacedCommand(invokedName) ?? `unknown command '${invokedName}'`}`,
        };

    const restArgs = args.slice(cmdIdx + 1);
    if (spec.rawPassthrough) return parseRawPassthrough(spec, invokedName, restArgs, globalOpts);

    const lookup = buildOptionLookup(spec);
    const state = { opts: buildDefaultOpts(spec), explicitOpts: new Set(), positionals: [], extraArgs: [] };
    if (invokedName === "skeleton") {
        state.opts.skeleton = true;
        state.explicitOpts.add("skeleton");
    }
    let afterDD = false;
    for (let i = 0; i < restArgs.length; ) {
        const tok = restArgs[i];
        if (!afterDD && tok === "--") {
            afterDD = true;
            i++;
            continue;
        }
        if (afterDD || (spec.passThrough && state.positionals.length > 0)) {
            if (afterDD && spec.splitAfterDoubleDash) state.extraArgs.push(tok);
            else state.positionals.push(tok);
            i++;
            continue;
        }
        if (tok === "-h" || tok === "--help")
            return { type: "help", command: spec.name, text: formatCommandHelp(spec) };
        const gNext = parseGlobalOptionAt(restArgs, i, globalOpts);
        if (gNext !== null) {
            if (typeof gNext === "object" && gNext.error)
                return { type: "error", code: 1, message: `✗ ${gNext.error}` };
            i = gNext;
            continue;
        }
        if (tok.startsWith("-")) {
            const eq = tok.indexOf("="),
                flagName = eq > 0 ? tok.slice(0, eq) : tok;
            const opt = lookup.byLong.get(flagName) || lookup.byShort.get(flagName);
            const ctx = { args: restArgs, i, lookup, state, spec, cwd };
            const res = opt
                ? applyLongOrShortOption(opt, eq > 0 ? tok.slice(eq + 1) : null, ctx)
                : tryConsumeShortClusterOrAttached(tok, ctx);
            if (res !== null) {
                if (typeof res === "object" && res.error) return { type: "error", code: 1, message: `✗ ${res.error}` };
                i = res;
                continue;
            }
            if (spec.passThrough || spec.allowDashPositionals) {
                state.positionals.push(tok);
                i++;
                continue;
            }
            return { type: "error", code: 1, message: `✗ unknown option '${tok}'${hintForSpec(spec)}` };
        }
        state.positionals.push(tok);
        i++;
    }
    const fin = finalizePositionals(spec, state.positionals, state.opts);
    if (fin.error) {
        return { type: "error", code: 1, message: `✗ ${fin.error}${hintForSpec(spec)}` };
    }
    return {
        type: "run",
        command: spec.dispatchCommand ?? spec.name,
        invokedName,
        globalOpts,
        opts: state.opts,
        positionals: fin.positionals,
        extraArgs: state.extraArgs,
        restArgs,
        explicitOpts: state.explicitOpts,
    };
}
