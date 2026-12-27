/**
 * Declarative zero-dependency CLI argument parser (`src/cli/argv.js`).
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { replacedCommand } from "../util/replaced.js";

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
const pair = (key, on, off, onDesc, offDesc, def = true) => [nb(key, off, offDesc, def), b(key, on, onDesc)];

const OPT_JSON = bf("json", "--json", "output as JSON");
const OPT_IN = v("in", "--in", "narrow to paths under prefix(es) — variadic/repeatable");
const OPT_DRY_RUN = bf("dryRun", "--dry-run", "preview changes without writing");
const OPT_REFRESH = pair(
    "refresh",
    "--refresh",
    "--no-refresh",
    "force graph freshness check",
    "skip freshness check — answer from graph as-is",
);
const OPT_FULL = [
    bf("full", "--full", "return full output without truncation"),
    b("full", "--raw", "alias for --full"),
];
const OPT_SOURCE = [
    b("source", "--source", "inline source excerpts (default: true)", { default: true }),
    nb("source", "--no-source", "omit inlined source excerpts", undefined),
];
const OPT_EXT = v("extensions", "--extensions", "code extensions to include", { short: "-e" });
const OPT_SETUP_COMMON = [
    v("agents", "--agents", "only these agents"),
    nb("bin", "--no-bin", "skip linking ~/.local/bin/plexer"),
    nb("skills", "--no-skills", "skip linking skills"),
    b("mcp", "--mcp", "register plexer MCP server"),
    nb("mcp", "--no-mcp", "skip MCP server registration", undefined),
    nb("hooks", "--no-hooks", "skip hook installation"),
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
    cmd("version", "Print the installed plexer version", [], []),
    cmd(
        "build",
        "Build plexer/ from your code — structural wiring graph + SQLite index ($0, offline)",
        [pos("dir", { optional: true, default: "." })],
        [
            OPT_EXT,
            ...pair(
                "reuse",
                "--reuse",
                "--no-reuse",
                "replay unchanged files from cache",
                "re-parse every file instead of replaying cache",
            ),
            ...pair(
                "followSubmodules",
                "--follow-submodules",
                "--no-follow-submodules",
                "include Git submodules recursively",
                "exclude Git submodules (default)",
                undefined,
            ),
            ...pair(
                "followNestedRepos",
                "--follow-nested-repos",
                "--no-follow-nested-repos",
                "include nested Git clones",
                "exclude untracked nested clones (default)",
                undefined,
            ),
            r("includeDir", "--include-dir", "override SKIP_DIRS for this repo", { default: [] }),
            r("onlyDir", "--only-dir", "only index files under this repo-relative path", { default: [] }),
            bf("cards", "--cards", "also write passive per-file markdown cards"),
            bf("exportWiring", "--export-wiring", "emit .graph/wiring.json alongside SQLite"),
            nb("gitignore", "--no-gitignore", "skip adding plexer/ to .gitignore"),
            nb("ignore", "--no-ignore", "skip writing .ignore"),
        ],
        { aliases: ["index", "sync"] },
    ),
    cmd(
        "check",
        "Fail if plexer/ is stale relative to the code (for CI)",
        [pos("dir", { optional: true })],
        [OPT_EXT, bf("strict", "--strict", "fail on missing or stale workspace repositories"), OPT_JSON],
    ),
    cmd(
        "read",
        "Read exact file:L1-L2, file:1-2, or file:symbol spans (supports --fold, --skeleton, --full/--raw, --limit, --max-bytes)",
        [pos("spans", { variadic: true, required: true })],
        [
            ...OPT_FULL,
            bf("fold", "--fold", "AST-fold file keeping focused symbol(s) verbatim"),
            bf("skeleton", "--skeleton", "show signatures-only skeleton instead of body lines"),
            bf("callers", "--callers", "append top cross-file callers for symbols in span"),
            bf(
                "hashes",
                "--hashes",
                "prefix each line with a 2-hex content hash anchor (L#xx:) for hash-anchored patch edits",
            ),
            r("focus", "--focus", "comma-separated symbol names to expand in folded view", {
                short: "-f",
                default: [],
            }),
            r("lines", "--lines", "comma-separated Lx-Ly line ranges to expand", { short: "-l", default: [] }),
            s("query", "--query", "extract JSON dotted key or regex matches from a spill log file"),
            s("section", "--section", "extract a Markdown heading section from a spill log file"),
            s("limit", "--limit", "max lines per span", { short: "-n" }),
            s("maxBytes", "--max-bytes", "max output byte budget"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["view"] },
    ),
    cmd(
        "batch",
        "Run multiple plexer commands via ';;'-separated inline args, bare file:span/cmd:arg shorthands, --files, --stdin/heredoc, JSON arrays, or JSON steps with id/after/on that reuse earlier output as $id.top",
        [pos("payload", { variadic: true, optional: true })],
        [
            bf("stdin", "--stdin", "read batch commands or JSON payload from stdin"),
            s("maxBytes", "--max-bytes", "stdout water-fill cap in bytes (default 8800)"),
            s("maxLines", "--max-lines", "max lines per read span (forwarded to read ops)"),
            bf("full", "--full", "forward --full to read/view ops and widen batch cap"),
            ...["read", "view", "grep", "callers", "blast"].map((k) =>
                r(k, `--${k}`, `add a ${k} op to the batch`, { default: [], noSplitCommas: true }),
            ),
            r("files", "--files", "add file or file:span read targets to the batch", {
                default: [],
                noSplitCommas: true,
            }),
            OPT_JSON,
        ],
        { aliases: ["_batch"] },
    ),
    cmd(
        "patch",
        "AST-guarded symbol or line-range edit (`<file:symbol>`, `<file:Lx-Ly>`, or `--batch` multi-file JSON)",
        [pos("target", { optional: true })],
        [
            s("body", "--body", "replacement body text", { short: "-b" }),
            s("bodyFile", "--body-file", "read replacement body text from file"),
            s("batch", "--batch", "JSON array of multi-file patch ops [{target,body,...}]"),
            bf("stdin", "--stdin", "read multi-file JSON patch ops from stdin"),
            s("mode", "--mode", "edit mode: replace | insert-before | insert-after | delete"),
            bf("insertBefore", "--insert-before", "insert body before target span"),
            bf("insertAfter", "--insert-after", "insert body after target span"),
            bf("delete", "--delete", "delete target span"),
            bf("lsp", "--lsp", "run LSP delta diagnostics after edit (auto-warms if cold)"),
            bf("strictLsp", "--strict-lsp", "roll back edit if LSP introduces new errors"),
            bf("test", "--test", "run graph-coupled impact tests after patching"),
            bf("rollbackOnFail", "--rollback-on-fail", "revert all patched files if --test fails"),
            bf("apply", "--apply", "apply changes directly (default behavior)"),
            OPT_DRY_RUN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["edit"] },
    ),
    cmd(
        "rename",
        "Graph-guided, scope-bound multi-file symbol rename (`<file:symbol>` or unambiguous `<symbol>`) with AST syntax guard",
        [pos("oldName", { required: true }), pos("newName", { required: true })],
        [
            OPT_IN,
            ...pair(
                "lsp",
                "--lsp",
                "--no-lsp",
                "fuse live LSP references (auto-warms if cold)",
                "skip opportunistic warm LSP fusion",
                undefined,
            ),
            bf("apply", "--apply", "apply rename directly (default behavior)"),
            bf("test", "--test", "run graph-coupled tests after applying"),
            bf("rollbackOnFail", "--rollback-on-fail", "revert all files if --test fails"),
            OPT_DRY_RUN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "move",
        "Move a file or directory and update AST imports/requires and doc/manifest/workflow/asset links",
        [pos("src", { required: true }), pos("dst", { required: true })],
        [
            bf("apply", "--apply", "apply move directly (default behavior)"),
            bf("test", "--test", "run graph-coupled tests after applying"),
            OPT_DRY_RUN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "callers",
        "Who calls/references a symbol (callees for --direction out; impact for --depth 2)",
        [pos("symbols", { variadic: true, required: true })],
        [
            s("direction", "--direction", "edge direction: in (callers) or out (callees)"),
            s("depth", "--depth", "transitive hop depth or 'all'", { short: "-d" }),
            s("limit", "--limit", "max hits per matched symbol", { short: "-n" }),
            ...OPT_SOURCE,
            ...OPT_FULL,
            bf("links", "--links", "also list doc/manifest/workflow/asset/mount links"),
            OPT_IN,
            s(
                "confidence",
                "--confidence",
                "edge confidence filter: extracted | all (default excludes interface_dispatch)",
            ),
            bf("all", "--all", "alias for --confidence all (include interface_dispatch)"),
            ...pair(
                "lsp",
                "--lsp",
                "--no-lsp",
                "fuse live LSP references (auto-warms if cold)",
                "skip opportunistic warm LSP fusion",
                undefined,
            ),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["callees", "impact"] },
    ),
    cmd(
        "blast",
        "Blast radius of file(s) or diff: edited symbols -> direct callers, tests, and drift links ($0, offline)",
        [pos("targets", { variadic: true, optional: true })],
        [
            s("file", "--file", "symbol-scoped post-edit impact for a single file"),
            {
                key: "diff",
                long: "--diff",
                type: "optionalString",
                desc: "symbol-scoped post-edit impact for git diff (optional base ref)",
            },
            s("base", "--base", "diff against this ref's merge base with HEAD"),
            s("depth", "--depth", "hops to walk or 'all' (default 2)", { short: "-d" }),
            s("limit", "--limit", "max callers/tests/drift links per file (default 5)", { short: "-n" }),
            s("format", "--format", "text (default) | markdown | mermaid | json"),
            bf("markdown", "--markdown", "output as Markdown"),
            bf("mermaid", "--mermaid", "output as Mermaid diagram"),
            OPT_JSON,
            s("exportViz", "--export-viz", "write interactive HTML page"),
            s("title", "--title", "subtitle on exported page"),
            ...pair(
                "lsp",
                "--lsp",
                "--no-lsp",
                "add the references that a language server finds",
                "skip opportunistic warm LSP fusion",
                undefined,
            ),
            ...pair("owners", "--owners", "--no-owners", "include git owner suggestions", "skip git owner suggestions"),
            v("prAuthor", "--pr-author", "PR author(s) to exclude from owner suggestions", { default: [] }),
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "diff",
        "AST-semantic git diff — changed symbols, signature deltas, caller blast, uncovered tests, and drift",
        [pos("dir", { optional: true })],
        [
            s("base", "--base", "diff against this ref's merge base with HEAD"),
            s("depth", "--depth", "caller blast hop depth (default 1)", { short: "-d" }),
            s("maxBytes", "--max-bytes", "cap rendered output bytes (default 6000)"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "test",
        "Run graph-selected impact tests for changed files with inline failure-to-symbol localization",
        [pos("targets", { variadic: true, optional: true })],
        [
            s("base", "--base", "diff against this ref's merge base with HEAD"),
            bf("all", "--all", "run full repo test command instead of coupled subset"),
            bf("strict", "--strict", "exit 2 when 0 graph-coupled tests match changed files"),
            OPT_DRY_RUN,
            s("maxBytes", "--max-bytes", "cap rendered output bytes (default 6000)"),
            s("timeout", "--timeout", "test runner timeout in ms (default 60000)"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "explore",
        "Start here: how X works, how X reaches Y, or everything about one symbol, with source, call paths, and impact",
        [pos("query", { variadic: true, optional: true })],
        [
            OPT_IN,
            s("budget", "--budget", "max output bytes (default 8000)"),
            s("maxBytes", "--max-bytes", "alias for --budget"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "diag",
        "Fast type diagnostics via warm LSP pool (TS/Luau/Python/Rust/Go) with CLI compiler fallback",
        [pos("file", { optional: true })],
        [
            ...pair("lsp", "--lsp", "--no-lsp", "prefer warm LSP server (default)", "force CLI compiler fallback"),
            s("timeout", "--timeout", "diagnostic timeout in ms (default 15000)"),
            s("maxItems", "--max-items", "max diagnostic items (default 25)"),
            s("maxBytes", "--max-bytes", "cap rendered output bytes (default 4000)"),
            OPT_JSON,
        ],
    ),
    cmd(
        "refactor",
        "Zero-token deterministic AST structural refactors (change-signature, extract, prune-dead, split-file; dry-run by default)",
        [pos("op", { required: true }), pos("target", { optional: true }), pos("extra", { optional: true })],
        [
            bf("apply", "--apply", "write validated changes to disk (default is dry-run preview)"),
            OPT_DRY_RUN,
            bf("test", "--test", "run graph-coupled tests after applying"),
            bf("rollbackOnFail", "--rollback-on-fail", "revert all files if --test fails"),
            r("addParam", "--add-param", "parameter to add (e.g. 'opts = {}'; repeatable)", { noSplitCommas: true }),
            r("passArg", "--pass-arg", "argument expression to insert at call sites for --add-param (repeatable)", {
                noSplitCommas: true,
            }),
            r("removeParam", "--remove-param", "parameter name or 0-based index to remove (repeatable)"),
            s("reorder", "--reorder", "comma-separated target parameter order (e.g. 'b,a')"),
            r("renameParam", "--rename-param", "rename parameter ('old:new'; repeatable)"),
            s("symbols", "--symbols", "comma-separated symbol names for split-file"),
            s("to", "--to", "destination relative file path for split-file"),
            bf("byCluster", "--by-cluster", "auto-select cohesive symbol cluster for split-file"),
            bf("strict", "--strict", "fail --test if no coupled tests exist or runner is missing"),
            bf("testAll", "--test-all", "run full test suite with --test instead of impact-selected tests"),
            s("timeoutMs", "--timeout-ms", "timeout in ms for --test execution"),
            s("maxBytes", "--max-bytes", "cap rendered output bytes"),
            bf("overwrite", "--overwrite", "allow split-file to overwrite an existing destination file"),
            s("maxIterations", "--max-iterations", "max fixed-point iterations for prune-dead"),
            OPT_IN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "grep",
        "Regex/literal search over indexed files grouped by enclosing symbol ($0, offline)",
        [pos("patterns", { variadic: true, required: true })],
        [
            bf("ignoreCase", "--ignore-case", "case-insensitive match", { short: "-i" }),
            bf("fixed", "--fixed", "literal string match", { short: "-F" }),
            bf("extendedRegexp", "--extended-regexp", "extended regex (default; accepted for rg/grep parity)", {
                short: "-E",
            }),
            bf("lineNumber", "--line-number", "show line numbers (default; accepted for rg/grep parity)", {
                short: "-n",
            }),
            r("regexp", "--regexp", "search pattern (repeatable, like rg/grep -e)", {
                short: "-e",
                noSplitCommas: true,
            }),
            bf("wordRegexp", "--word-regexp", "whole word/identifier boundaries only", { short: "-w" }),
            bf("filesWithMatches", "--files-with-matches", "print only matching file paths", { short: "-l" }),
            bf("count", "--count", "print per-file match counts", { short: "-c" }),
            s("maxCount", "--max-count", "stop matching a file after N hits", { short: "-m" }),
            s("afterContext", "--after-context", "trailing context lines", { short: "-A" }),
            s("beforeContext", "--before-context", "leading context lines", { short: "-B" }),
            s("context", "--context", "surrounding context lines", { short: "-C" }),
            r("ext", "--ext", "filter by file extension (e.g. .ts,.luau)"),
            v("path", "--path", "alias for --in (narrow to paths under prefix)"),
            s("maxLines", "--max-lines", "cap rendered output lines"),
            s("maxBytes", "--max-bytes", "cap rendered output bytes"),
            ...OPT_SOURCE,
            ...OPT_FULL,
            OPT_IN,
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { allowDashPositionals: true },
    ),
    cmd(
        "map",
        "Directories, most used symbols, and how to test, build and lint (optionally for one [path])",
        [pos("pathOrDir", { optional: true })],
        [
            OPT_IN,
            s("maxDirs", "--max-dirs", "max directory entries shown (default 16)"),
            s("limit", "--limit", "alias for --max-dirs", { short: "-n" }),
            s("maxLines", "--max-lines", "alias for --max-dirs"),
            s("depth", "--depth", "directory grouping depth hint"),
            bf("clusters", "--clusters", "include subsystem community clusters and cross-cluster bridges"),
            bf("churn", "--churn", "include git commit churn hotspots"),
            s("since", "--since", "git history window for --churn"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
        { aliases: ["tree", "ls", "files", "overview"] },
    ),
    cmd(
        "status",
        "Canonical summary of repo root/worktree, daemon, SQLite graph_version, counts, and friction events",
        [pos("dir", { optional: true })],
        [
            bf("friction", "--friction", "show recent CLI/hook friction events"),
            s("limit", "--limit", "max friction events to display (default 20)", { short: "-n" }),
            s("kind", "--kind", "filter friction events by kind"),
            OPT_JSON,
            ...OPT_REFRESH,
        ],
    ),
    cmd(
        "viz",
        "Serve or export interactive HTML5 canvas visualization of the codebase graph",
        [pos("dir", { optional: true })],
        [
            s("port", "--port", "port to serve on", { short: "-p", default: "4400" }),
            ...pair("open", "--open", "--no-open", "open browser", "don't open browser"),
            s("export", "--export", "write standalone index.html"),
            s("title", "--title", "subtitle on exported page"),
            s("tabs", "--tabs", "comma-separated tabs"),
        ],
    ),
    cmd(
        "mcp",
        "Serve the graph over MCP (stdio)",
        [pos("dir", { optional: true })],
        [
            b("codeMode", "--code-mode", "expose 2 code-mode tools (default)", { default: true }),
            bf("legacyTools", "--legacy-tools", "expose all 9 individual MCP tools"),
        ],
    ),
    cmd(
        "health",
        "Codebase health scan, check, tree, fix, qualitative review, and trend",
        [pos("args", { variadic: true, optional: true })],
        [],
        { rawPassthrough: true },
    ),
    cmd(
        "init",
        "Wire Plexer globally and into a target repository",
        [pos("dir", { optional: true, default: "." })],
        [
            b("global", "--global", "global install only", { short: "-g" }),
            nb("global", "--no-global", "skip global writes"),
            nb("build", "--no-build", "skip building graph"),
            bf("allAgents", "--all-agents", "write instruction files for all agents"),
            bf("listAgents", "--list-agents", "list known agent ids"),
            nb("statusline", "--no-statusline", "skip Claude statusLine"),
            ...OPT_SETUP_COMMON,
        ],
    ),
    cmd(
        "setup",
        "Install or repair global integrations, or check Codex and Antigravity configuration",
        [],
        [...OPT_SETUP_COMMON, bf("check", "--check", "inspect Codex and Antigravity without writing files"), OPT_JSON],
    ),
    cmd(
        "uninstall",
        "Remove every file and config entry plexer has written to this repo",
        [pos("dir", { optional: true, default: "." })],
        [
            bf("yes", "--yes", "actually remove files", { short: "-y" }),
            OPT_DRY_RUN,
            bf("keepCache", "--keep-cache", "keep plexer/ cache"),
            nb("global", "--no-global", "leave out-of-repo files alone"),
            OPT_JSON,
        ],
        { aliases: ["retract"] },
    ),
    cmd(
        "exec",
        "Run a shell command with deterministic output compression",
        [pos("cmd", { variadic: true, optional: true })],
        [
            bf("raw", "--raw", "disable output compression"),
            ...pair("cache", "--cache", "--no-cache", "allow exec cache", "bypass exec cache"),
            s("maxBytes", "--max-bytes", "max compressed stdout bytes"),
            s("sh", "--sh", "shell command string via sh/bash -c"),
            s("b64", "--b64", "base64-encoded shell command string"),
        ],
        { passThrough: true },
    ),
    cmd(
        "config",
        "Get, set, or reset middleware token-economy configuration",
        [
            pos("action", { optional: true, default: "get" }),
            pos("key", { optional: true }),
            pos("value", { optional: true }),
        ],
        [bf("global", "--global", "use global ~/.config/plexer/config.json", { short: "-g" }), OPT_JSON],
    ),
    cmd(
        "learn",
        "Store, list, or remove graph-anchored local learnings (scoped to file/symbol)",
        [pos("action", { optional: true, default: "list" }), pos("args", { variadic: true, optional: true })],
        [
            s("file", "--file", "anchor file or directory path"),
            s("scope", "--scope", "alias for --file"),
            s("symbol", "--symbol", "anchor symbol name"),
            s("kind", "--kind", "learning kind: invariant | pitfall | decision | note", { default: "note" }),
            s("limit", "--limit", "max learnings to list (default 50)", { short: "-n" }),
            OPT_JSON,
        ],
    ),
];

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
    return `${[
        "Usage: plexer [options] [command]",
        "",
        `Structural context graph & offline codebase tools (v${version})`,
        "",
        "Global Options:",
        "  --dir <path>      context graph directory (default: <repo>/plexer)",
        "  --session <id>    optional session id",
        "  --no-daemon       skip local plexerd socket fast-path",
        "  -v, --version     output the version number",
        "  -h, --help        display help for command",
        "",
        "Commands:",
        ...COMMAND_SPECS.filter((sp) => sp.name !== "_batch").map((sp) => {
            const label = `${sp.name}${sp.aliases?.length ? ` (${sp.aliases.join(", ")})` : ""}`;
            const gap = label.length >= 22 ? "  " : " ".repeat(24 - label.length);
            return `  ${label}${gap}${sp.description}`;
        }),
    ].join("\n")}\n`;
}

function formatCommandHelp(spec, version = "") {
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
    const seen = new Set(),
        optLines = [];
    for (const opt of spec.options) {
        const label = opt.short ? `${opt.short}, ${opt.long}` : `    ${opt.long}`;
        if (!seen.has(label)) {
            seen.add(label);
            optLines.push(`  ${label.padEnd(24)}${opt.desc || ""}`);
        }
    }
    return `${[
        `Usage: plexer ${spec.name}${posStr ? ` ${posStr}` : ""} [options]`,
        "",
        spec.description,
        "",
        "Options:",
        ...optLines,
        `  ${"-h, --help".padEnd(24)}display help for command`,
        ...(version ? ["", `plexer v${version}`] : []),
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
    const state = { opts: buildDefaultOpts(spec), explicitOpts: new Set(), positionals: [] };
    let afterDD = false;
    for (let i = 0; i < restArgs.length; ) {
        const tok = restArgs[i];
        if (!afterDD && tok === "--") {
            afterDD = true;
            i++;
            continue;
        }
        if (afterDD || (spec.passThrough && state.positionals.length > 0)) {
            state.positionals.push(tok);
            i++;
            continue;
        }
        if (tok === "-h" || tok === "--help")
            return { type: "help", command: spec.name, text: formatCommandHelp(spec, version) };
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
        command: spec.name,
        invokedName,
        globalOpts,
        opts: state.opts,
        positionals: fin.positionals,
        restArgs,
        explicitOpts: state.explicitOpts,
    };
}
