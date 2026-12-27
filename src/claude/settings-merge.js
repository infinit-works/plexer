import {
    formatHostHookCommand,
    formatPlexerHookCommand,
    projectDirExpression,
    withoutPlexerHooks,
} from "../util/config-write.js";

const PROJECT_DIR = projectDirExpression("CLAUDE");
const REPO_HELPERS = `${PROJECT_DIR}/.claude/helpers`;
const SL_CMD = formatPlexerHookCommand(`${REPO_HELPERS}/plexer-statusline.cjs`, "", { fallbackJson: "" });
const FOOTER = "plexer/[\\w./-]+\\.md";
// Pre-approve only commands that cannot write files, run programs, or send data elsewhere.
// `blast --export-viz` writes a file, so `blast` gets no wildcard.
const READ_ONLY_COMMANDS = ["explore", "read", "grep", "callers", "map", "status"];
const ALLOW_ENTRIES = [...READ_ONLY_COMMANDS.map((name) => `Bash(plexer ${name}:*)`), "Bash(plexer blast --diff)"];
const LEGACY_ALLOW_RE = /^Bash\((?:plexer|npx (?:plexer|@plexer\/cli))(?::|\))/;

function hookCmd(arg, helpers = REPO_HELPERS, platform = process.platform) {
    const isLiteral = helpers !== REPO_HELPERS;
    return formatHostHookCommand(`${helpers}/plexer-hooks.cjs`, arg, {
        portable: true,
        literal: isLiteral,
        projectDirExpr: PROJECT_DIR,
        quoteArg: false,
        platform,
    });
}

const HOOK_SPECS = [
    ["PreToolUse", "Read|Bash|Grep|Glob", "pre-tool-use", 8],
    ["PostToolUse", "Write|Edit|MultiEdit", "post-edit", 10],
    ["PostToolUse", "Read|ExitPlanMode|Bash", "post-tool-use", 8],
    ["PostToolUseFailure", "Bash", "post-tool-use", 8],
    ["UserPromptSubmit", null, "prompt", 15],
    ["SessionStart", "startup|resume|compact", "session-start", 8],
    ["PreCompact", null, "pre-compact", 5],
    ["Stop", null, "stop", 8],
];

function plexerBlocks(helpers, platform = process.platform) {
    const out = {};
    for (const [event, matcher, arg, timeout] of HOOK_SPECS) {
        const block = { hooks: [{ type: "command", command: hookCmd(arg, helpers, platform), timeout }] };
        if (matcher) block.matcher = matcher;
        (out[event] ??= []).push(block);
    }
    return out;
}

export const isPlexerAllowEntry = (entry) => ALLOW_ENTRIES.includes(entry) || LEGACY_ALLOW_RE.test(String(entry));
export const isPlexerFooterRegex = (re) => String(re) === FOOTER;
export const isPlexerStatusline = (value) =>
    Boolean(
        value &&
            typeof value === "object" &&
            typeof value.command === "string" &&
            value.command.includes("plexer-statusline.cjs"),
    );

export function statuslineWanted(opts = {}) {
    const v = process.env.PLEXER_NO_STATUSLINE;
    const envOff = v !== undefined && v !== "" && v !== "0" && v !== "false";
    return opts.statusline !== false && !envOff;
}

function applyStatusline(merged, key, warnings, wanted, foreignWarning) {
    const current = merged[key];
    const ours = isPlexerStatusline(current);
    if (!current || ours) {
        if (wanted) merged[key] = { type: "command", command: SL_CMD };
        else delete merged[key];
    } else {
        warnings.push(foreignWarning);
    }
}

export function mergePlexerSettings(existing, opts = {}) {
    const { merged } = opts.hooks === false ? { merged: { ...(existing ?? {}) } } : mergePlexerHooks(existing);
    const warnings = [];
    const wanted = statuslineWanted(opts);
    applyStatusline(
        merged,
        "statusLine",
        warnings,
        wanted,
        "Existing statusLine left untouched (a session allows only one). To use Plexer, point it at .claude/helpers/plexer-statusline.cjs.",
    );
    applyStatusline(merged, "subagentStatusLine", warnings, wanted, "Existing subagentStatusLine left untouched.");
    const priorFooter = Array.isArray(merged.footerLinksRegexes) ? merged.footerLinksRegexes : [];
    merged.footerLinksRegexes = [...priorFooter.filter((r) => !isPlexerFooterRegex(r)), FOOTER];
    merged.permissions = { ...(merged.permissions ?? {}) };
    const priorAllow = Array.isArray(merged.permissions.allow) ? merged.permissions.allow : [];
    merged.permissions.allow = [...priorAllow.filter((e) => !isPlexerAllowEntry(e)), ...ALLOW_ENTRIES];
    return { merged, warnings };
}

export function mergePlexerHooks(existing, helpers, opts = {}) {
    const merged = { ...(existing ?? {}), hooks: { ...(existing?.hooks ?? {}) } };
    for (const [event, blocks] of Object.entries(plexerBlocks(helpers, opts?.platform ?? process.platform))) {
        const prior = Array.isArray(merged.hooks[event]) ? merged.hooks[event] : [];
        merged.hooks[event] = [...withoutPlexerHooks(prior), ...blocks];
    }
    return { merged };
}
