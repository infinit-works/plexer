"use strict";
/** What a hook client decides without the index. Shared by the Node client and the background process. */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PROMPT_EVENTS = new Set([
    "prompt",
    "codex-prompt",
    "agy-pre-invocation",
    "user-prompt-submit",
    "gemini-before-agent",
    "cursor-before-submit",
]);
const POST_TOOL_EVENTS = new Set([
    "agy-post-tool",
    "post-tool-use",
    "post-tool",
    "codex-post-tool",
    "codex-post-edit",
    "gemini-after-tool",
]);
const PRE_TOOL_EVENTS = new Set([
    "agy-pre-tool",
    "pre-tool-use",
    "claude-pre-tool",
    "codex-pre-tool",
    "gemini-before-tool",
]);
const SHELL_TOOLS =
    "run_command|Bash|run_shell_command|shell|exec|exec_command|shell_command|execute_command|local_shell|read_file|view_file|Read";
const PRE_TOOLS = new RegExp(`^(?:${SHELL_TOOLS}|grep_search|Grep|find_by_name|Glob)$`, "i");
const POST_TOOLS = new RegExp(
    `^(?:${SHELL_TOOLS}|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|sed_file|delete_file|Edit|Write|MultiEdit|NotebookEdit|apply_patch|replace|str_replace_editor|plexer_edit|enter_plan_mode|EnterPlanMode|exit_plan_mode|ExitPlanMode)$`,
    "i",
);
/** Settings that a hook reads from the caller's environment. */
const SETTING_KEYS = [
    "PLEXER_NO_EXEC_COMPRESS",
    "PLEXER_EXEC_COMPRESS",
    "PLEXER_EXEC_MAX_BYTES",
    "PLEXER_NO_EXEC_CACHE",
    "PLEXER_EXEC_CACHE",
    "PLEXER_EXEC_CACHE_TTL_MS",
    "PLEXER_NO_SYNTAX_GUARD",
    "PLEXER_SYNTAX_GUARD",
    "PLEXER_NO_TERSE",
    "PLEXER_TERSE",
    "PLEXER_QUALITY_PROFILE",
    "PLEXER_EXTRA_TEST_RUNNERS",
    "PLEXER_DEBUG",
];

/** The answer that changes nothing. */
const neutralAnswer = (event) =>
    ["agy-pre-tool", "agy-stop", "agy-post-cascade-response"].includes(event) ? '{"decision":"allow"}\n' : "{}\n";

/** True for a tool that no hook looks at. */
function isUnwatchedTool(event, input) {
    const name = String(input?.toolCall?.name ?? input?.tool_name ?? input?.toolName ?? "").trim();
    if (!name) return false;
    return POST_TOOL_EVENTS.has(event) ? !POST_TOOLS.test(name) : PRE_TOOL_EVENTS.has(event) && !PRE_TOOLS.test(name);
}

function anyParent(startDir, home, test) {
    let dir = path.resolve(startDir);
    for (let i = 0; i < 25 && dir !== home; i++) {
        if (test(dir)) return true;
        const parent = path.dirname(dir);
        if (parent === dir) return false;
        dir = parent;
    }
    return false;
}

function mentions(file, pattern) {
    try {
        return pattern.test(fs.readFileSync(file, "utf8"));
    } catch {
        return false;
    }
}

/** Installed for the user and for the project: then the user's hook leaves the answer to the project's. */
function isDuplicateSetup({ event, script, input, env = process.env, cwd = process.cwd() }) {
    if (!script) return false;
    const file = path.resolve(cwd, script),
        home = path.resolve(env.HOME || os.homedir()),
        within = (...dir) => file.startsWith(path.join(...dir) + path.sep);
    if (within(home, ".gemini", "config", "plugins"))
        return (
            event.startsWith("agy-") &&
            anyParent(env.ANTIGRAVITY_PROJECT_DIR || input?.workspacePaths?.[0] || cwd, home, (dir) =>
                mentions(
                    path.join(dir, ".agents", "hooks.json"),
                    /plexer-hook-client\.cjs|plexer-hook-run\.sh|plexer-hooks\.cjs|\bplexer\s+_hook\b/,
                ),
            )
        );
    const installs = [
        [path.join(home, ".claude", "helpers"), env.CLAUDE_PROJECT_DIR, ".claude/settings.json"],
        [path.join(home, ".gemini", "hooks", "plexer"), env.GEMINI_PROJECT_DIR, ".gemini/settings.json"],
        [
            path.join(env.CODEX_HOME || path.join(home, ".codex"), "hooks", "plexer"),
            env.CODEX_PROJECT_DIR,
            ".codex/hooks.json",
        ],
    ];
    const [, project, config] = installs.find(([dir]) => within(dir)) ?? [];
    return Boolean(
        config &&
            anyParent(project || cwd, home, (dir) => {
                const helper = path.join(dir, path.dirname(config), "helpers", "plexer-hooks.cjs");
                return (
                    mentions(path.join(dir, config), /plexer-hooks\.cjs/) &&
                    (config === ".codex/hooks.json" || fs.existsSync(helper))
                );
            }),
    );
}

function buildHookRequest({ event, parsedInput, version, pkgRoot, env = process.env, cwd = process.cwd() }) {
    const settings = SETTING_KEYS.filter((key) => env[key]).map((key) => [key, env[key]]);
    return {
        id: 1,
        type: "hook",
        close: true,
        event,
        version,
        input: parsedInput,
        envFlags: {
            disableHooks: env.PLEXER_DISABLE_HOOKS === "1" || env.PLEXER_DISABLED === "1" ? true : undefined,
            antigravityWorkspacePaths: env.ANTIGRAVITY_WORKSPACE_PATHS || undefined,
            middlewareEnv: settings.length ? Object.fromEntries(settings) : undefined,
            pluginRoot: env.PLUGIN_ROOT || pkgRoot,
            callerCwd: cwd,
            claudeProjectDir: env.CLAUDE_PROJECT_DIR || undefined,
            codexProjectDir: env.CODEX_PROJECT_DIR || undefined,
            geminiProjectDir: env.GEMINI_PROJECT_DIR || undefined,
            antigravityProjectDir: env.ANTIGRAVITY_PROJECT_DIR || undefined,
            cursorProjectDir: env.CURSOR_PROJECT_DIR || undefined,
            plexerSessionId: env.PLEXER_SESSION_ID || undefined,
            antigravityConversationId: env.ANTIGRAVITY_CONVERSATION_ID || undefined,
            claudeSessionId: env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || undefined,
            codexThreadId: env.CODEX_THREAD_ID || undefined,
            codexSessionId: env.CODEX_SESSION_ID || undefined,
            cursorTraceId: env.CURSOR_TRACE_ID || undefined,
        },
    };
}

module.exports = { PROMPT_EVENTS, buildHookRequest, isDuplicateSetup, isUnwatchedTool, neutralAnswer };
