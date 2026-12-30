import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hooksShim } from "../claude/shim-template.js";
import { claudeDistDir } from "../util/claude-paths.js";
import {
    formatHostHookCommand,
    projectDirExpression,
    updateJsonConfig,
    withoutPlexerHooks,
    writeOwned,
} from "../util/config-write.js";
import { dirExists, writeFileAtomic } from "../util/fs.js";
import { codexHome } from "../util/paths.js";
import { instructionBody } from "./instructions.js";
import { PLEXER_END, PLEXER_START, upsertSection } from "./sections.js";

const GEMINI_PROJECT_EXPR = projectDirExpression("GEMINI");
const CURSOR_PROJECT_EXPR = projectDirExpression("CURSOR");

export function formatFastHostHookCommand(shimPath, sub, opts = {}) {
    return formatHostHookCommand(shimPath, sub, opts);
}

function upsertGroupedHookEvents(id, path, entries, buildEntry, initRoot) {
    return updateJsonConfig(id, path, (root) => {
        if (initRoot) initRoot(root);
        const hooks = (root.hooks ??= {});
        if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return "unparseable";
        const byEvent = new Map();
        for (const d of entries) {
            if (!byEvent.has(d.event)) byEvent.set(d.event, []);
            byEvent.get(d.event).push(d);
        }
        for (const [event, group] of byEvent) {
            if (hooks[event] !== undefined && !Array.isArray(hooks[event])) return "unparseable";
            const prior = Array.isArray(hooks[event]) ? hooks[event] : [];
            hooks[event] = [...withoutPlexerHooks(prior), ...group.map(buildEntry)];
        }
    });
}

const GEMINI_HOOK_DEFS = [
    { event: "BeforeAgent", matcher: "*", name: "plexer-before-agent", sub: "gemini-before-agent", timeout: 15000 },
    {
        event: "BeforeTool",
        matcher: "read_file|run_shell_command|grep_search|glob",
        name: "plexer-before-tool",
        sub: "gemini-before-tool",
        timeout: 8000,
    },
    {
        event: "AfterTool",
        matcher: "read_file|write_file|replace|run_shell_command|ExitPlanMode",
        name: "plexer-after-tool",
        sub: "gemini-after-tool",
        timeout: 8000,
    },
];

const CURSOR_HOOK_DEFS = [
    { event: "beforeSubmitPrompt", sub: "cursor-before-submit", timeout: 15 },
    { event: "afterFileEdit", sub: "cursor-after-file-edit", timeout: 10 },
];

const CODEX_HOOK_DEFS = [
    { event: "SessionStart", matcher: "startup|resume|compact", sub: "session-start", timeout: 10 },
    { event: "UserPromptSubmit", sub: "codex-prompt", timeout: 15 },
    {
        event: "PreToolUse",
        matcher: "Read|Bash|Grep|Glob|shell|exec|exec_command|shell_command|local_shell",
        sub: "codex-pre-tool",
        timeout: 8,
    },
    { event: "PostToolUse", matcher: "apply_patch|Write|Edit|MultiEdit", sub: "codex-post-edit", timeout: 10 },
    {
        event: "PostToolUse",
        matcher: "Read|ExitPlanMode|Bash|shell|exec|exec_command|shell_command|local_shell",
        sub: "codex-post-tool",
        timeout: 8,
    },
    { event: "PreCompact", sub: "pre-compact", timeout: 5 },
    { event: "Stop", sub: "codex-stop", timeout: 10 },
];

const hookTarget = (hostId, scope, id, path, what) => ({ hostId, scope, kind: "hook", id, path, what });

const FEATURES_TABLE = /^\[features\](?:\s*#.*)?$/;
const HOOKS_KEY = /^hooks\s*=\s*(true|false)(?:\s*(#.*))?$/;
const LEGACY_CODEX_HOOKS_KEY = /^codex_hooks\s*=\s*(true|false)(?:\s*(#.*))?$/;
const PLEXER_MANAGED_HOOKS_LINE = /^\s*(?:hooks|codex_hooks)\s*=\s*true\s*#\s*plexer\s*$/;

function skipTomlQuoted(line, start, quote) {
    let i = start + 1;
    while (i < line.length) {
        if (quote === '"' && line[i] === "\\") i += 2;
        else if (line[i] === quote) return i + 1;
        else i += 1;
    }
    return i;
}

function advanceTomlTripleState(line, tripleDelim) {
    let delim = tripleDelim;
    let i = 0;
    while (i < line.length) {
        if (delim) {
            if (delim === '"""' && line[i] === "\\") i += 2;
            else if (line.startsWith(delim, i)) {
                delim = null;
                i += 3;
            } else i += 1;
            continue;
        }
        if (line[i] === "#") break;
        if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
            delim = line.slice(i, i + 3);
            i += 3;
        } else if (line[i] === '"' || line[i] === "'") {
            i = skipTomlQuoted(line, i, line[i]);
        } else i += 1;
    }
    return delim;
}

function findFeaturesSectionRange(lines) {
    let featStart = -1;
    let tripleDelim = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const wasInTriple = tripleDelim !== null;
        tripleDelim = advanceTomlTripleState(line, tripleDelim);
        if (wasInTriple || tripleDelim !== null) continue;
        if (FEATURES_TABLE.test(line.trim())) {
            featStart = i;
            break;
        }
    }
    if (featStart < 0) return { featStart: -1, featEnd: -1, bodyIndices: [] };
    let featEnd = featStart + 1;
    const bodyIndices = [];
    tripleDelim = null;
    for (; featEnd < lines.length; featEnd++) {
        const line = lines[featEnd];
        const wasInTriple = tripleDelim !== null;
        tripleDelim = advanceTomlTripleState(line, tripleDelim);
        if (wasInTriple) continue;
        if (tripleDelim === null && line.trimStart().startsWith("[")) break;
        if (tripleDelim === null) bodyIndices.push(featEnd);
    }
    return { featStart, featEnd, bodyIndices };
}

function findHooksFeatureEntries(lines, bodyIndices) {
    let hooksEntry = null;
    let legacyEntry = null;
    for (const i of bodyIndices) {
        const trimmed = lines[i].trim();
        const hm = !hooksEntry && HOOKS_KEY.exec(trimmed);
        if (hm) {
            hooksEntry = { i, val: hm[1], comment: hm[2] };
            continue;
        }
        const lm = !legacyEntry && LEGACY_CODEX_HOOKS_KEY.exec(trimmed);
        if (lm) legacyEntry = { i, val: lm[1], comment: lm[2] };
    }
    return { hooksEntry, legacyEntry };
}

function formatEnabledHooksLine(line, comment) {
    const indent = line.match(/^\s*/)?.[0] ?? "";
    return `${indent}hooks = true${comment ? ` ${comment}` : ""}`;
}

export function codexHooksFeatureSection(text) {
    const raw = String(text ?? "");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r\n|\n/);
    const { featStart, bodyIndices } = findFeaturesSectionRange(lines);
    if (featStart < 0) {
        const doubleEol = eol + eol;
        const sep = raw.trim() === "" ? "" : raw.endsWith(doubleEol) ? "" : raw.endsWith(eol) ? eol : doubleEol;
        return { status: "missing", next: `${raw}${sep}[features]${eol}hooks = true # plexer${eol}` };
    }
    const { hooksEntry, legacyEntry } = findHooksFeatureEntries(lines, bodyIndices);
    const hasManagedLegacy = Boolean(legacyEntry && PLEXER_MANAGED_HOOKS_LINE.test(lines[legacyEntry.i]));
    if (hooksEntry) {
        if (hooksEntry.val === "true") {
            if (!hasManagedLegacy) return { status: "configured", next: raw };
            lines.splice(legacyEntry.i, 1);
            return { status: "configured", next: lines.join(eol) };
        }
        lines[hooksEntry.i] = formatEnabledHooksLine(lines[hooksEntry.i], hooksEntry.comment);
        if (hasManagedLegacy) lines.splice(legacyEntry.i, 1);
        return { status: "disabled", next: lines.join(eol) };
    }
    if (legacyEntry) {
        if (legacyEntry.val === "true") {
            if (!hasManagedLegacy) return { status: "configured", next: raw };
            lines[legacyEntry.i] = formatEnabledHooksLine(lines[legacyEntry.i], "# plexer");
            return { status: "configured", next: lines.join(eol) };
        }
        lines[legacyEntry.i] = formatEnabledHooksLine(lines[legacyEntry.i], legacyEntry.comment);
        return { status: "disabled", next: lines.join(eol) };
    }
    lines.splice(featStart + 1, 0, "hooks = true # plexer");
    return { status: "missing", next: lines.join(eol) };
}

export function stripCodexHooksFeature(text) {
    const raw = String(text ?? "");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r\n|\n/);
    const { featStart, featEnd, bodyIndices } = findFeaturesSectionRange(lines);
    if (featStart < 0) return { rest: raw, found: false };
    const bodySet = new Set(bodyIndices);
    let found = false;
    const body = [];
    for (let i = featStart + 1; i < featEnd; i++) {
        if (bodySet.has(i) && PLEXER_MANAGED_HOOKS_LINE.test(lines[i])) {
            found = true;
            continue;
        }
        body.push(lines[i]);
    }
    if (!found) return { rest: raw, found: false };
    const hasRemaining = body.some((l) => l.trim() !== "");
    const before = lines.slice(0, featStart);
    const after = lines.slice(featEnd);
    const out = hasRemaining
        ? [...before, lines[featStart], ...body, ...after]
        : [
              ...before
                  .join("\n")
                  .replace(/\n+$/, "")
                  .split("\n")
                  .filter((l, _idx, arr) => !(arr.length === 1 && l === "")),
              ...after,
          ];
    const joined = out.join(eol);
    const trimmed = joined.replace(/(?:\r\n|\n)+$/, "");
    return { rest: joined.trim() === "" ? "" : `${trimmed}${eol}`, found: true };
}

function upsertCodexHooksFeature(path) {
    const existed = existsSync(path);
    const text = existed ? readFileSync(path, "utf8") : "";
    const { next } = codexHooksFeatureSection(text);
    if (text === next) return { id: "codex-hooks-feature", path, action: "unchanged" };
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, next);
    return { id: "codex-hooks-feature", path, action: existed ? "updated" : "created" };
}

export function hookTargets(home) {
    const base = codexHome(home);
    if (!dirExists(base)) return [];
    return [
        hookTarget(
            "agents",
            "global",
            "codex-hook-shim",
            join(base, "hooks", "plexer", "plexer-hooks.cjs"),
            "post-edit hook shim",
        ),
        hookTarget(
            "agents",
            "global",
            "codex-hooks",
            join(base, "hooks.json"),
            "SessionStart / UserPromptSubmit / PostToolUse / Stop",
        ),
        hookTarget(
            "agents",
            "global",
            "codex-hooks-feature",
            join(base, "config.toml"),
            "enable [features] hooks = true",
        ),
    ];
}

export function codexHookEntries(shimPath, opts = {}) {
    return CODEX_HOOK_DEFS.map(({ event, sub, timeout, matcher }) => ({
        event,
        entry: {
            ...(matcher && { matcher }),
            hooks: [{ type: "command", command: formatFastHostHookCommand(shimPath, sub, opts), timeout }],
        },
    }));
}

export function geminiHookEntries(shimPath, opts = {}) {
    return GEMINI_HOOK_DEFS.map((d) => ({
        event: d.event,
        entry: {
            matcher: d.matcher,
            hooks: [
                {
                    name: d.name,
                    type: "command",
                    command: formatFastHostHookCommand(shimPath, d.sub, opts),
                    timeout: d.timeout,
                },
            ],
        },
    }));
}

export function codexInstructionsTarget(home, { hooks = true } = {}) {
    const base = codexHome(home);
    if (!dirExists(base)) return null;
    return {
        hostId: "agents",
        scope: "global",
        kind: "instruction",
        id: "codex-instructions",
        path: join(base, "AGENTS.md"),
        what: "global Codex fenced plexer instructions",
        hooks,
    };
}

export function isCodexInstructionsConfigured(text, { hooks = true } = {}) {
    const lines = String(text ?? "").split(/\r\n|\n/);
    const start = lines.findIndex((l) => l.trim() === PLEXER_START);
    const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && l.trim() === PLEXER_END);
    if (start < 0 || end < 0) return false;
    const expected = `${PLEXER_START}\n${instructionBody({ hooks }).replace(/\r/g, "").replace(/\s+$/, "")}\n${PLEXER_END}`;
    return lines.slice(start, end + 1).join("\n") === expected;
}

export function installCodexInstructions(home, { hooks = true } = {}) {
    const target = codexInstructionsTarget(home, { hooks });
    if (!target) return [];
    const { action } = upsertSection(target.path, instructionBody({ hooks }));
    return [{ id: target.id, path: target.path, action }];
}

export function installCodexHooks(home) {
    const targets = hookTargets(home);
    if (targets.length === 0) return [];
    const shimPath = targets[0].path;
    return [
        writeOwned("codex-hook-shim", shimPath, hooksShim(claudeDistDir()), 0o755),
        upsertGroupedHookEvents("codex-hooks", targets[1].path, codexHookEntries(shimPath), (d) => d.entry),
        upsertCodexHooksFeature(targets[2].path),
    ];
}

export function geminiHookTargets({ home, repo } = {}) {
    return [
        ...(home
            ? [
                  hookTarget(
                      "gemini",
                      "global",
                      "gemini-hook-shim-global",
                      join(home, ".gemini", "hooks", "plexer", "plexer-hooks.cjs"),
                      "global Gemini hook shim",
                  ),
                  hookTarget(
                      "gemini",
                      "global",
                      "gemini-hooks-global",
                      join(home, ".gemini", "settings.json"),
                      "global Gemini CLI hook entries",
                  ),
              ]
            : []),
        ...(repo
            ? [
                  hookTarget(
                      "gemini",
                      "repo",
                      "gemini-hook-shim",
                      join(repo, ".gemini", "helpers", "plexer-hooks.cjs"),
                      "repo Gemini hook shim",
                  ),
                  hookTarget(
                      "gemini",
                      "repo",
                      "gemini-hooks",
                      join(repo, ".gemini", "settings.json"),
                      "repo Gemini CLI hook entries",
                  ),
              ]
            : []),
    ];
}

export function installGeminiHooks({ home, repo } = {}) {
    const shimBody = hooksShim(claudeDistDir());
    const pairs = [
        home && {
            shim: join(home, ".gemini", "hooks", "plexer", "plexer-hooks.cjs"),
            cfg: join(home, ".gemini", "settings.json"),
            sfx: "-global",
            portable: false,
        },
        repo && {
            shim: join(repo, ".gemini", "helpers", "plexer-hooks.cjs"),
            shimExpr: `${GEMINI_PROJECT_EXPR}/.gemini/helpers/plexer-hooks.cjs`,
            cfg: join(repo, ".gemini", "settings.json"),
            sfx: "",
            portable: true,
            projectDirExpr: GEMINI_PROJECT_EXPR,
        },
    ].filter(Boolean);
    return pairs.flatMap((pair) => [
        writeOwned(`gemini-hook-shim${pair.sfx}`, pair.shim, shimBody, 0o755),
        upsertGroupedHookEvents(
            `gemini-hooks${pair.sfx}`,
            pair.cfg,
            geminiHookEntries(
                pair.portable ? pair.shimExpr : pair.shim,
                pair.portable ? { portable: true, projectDirExpr: pair.projectDirExpr } : {},
            ),
            (d) => d.entry,
        ),
    ]);
}

export function cursorHookTargets(repo) {
    if (!repo) return [];
    return [
        hookTarget(
            "cursor",
            "repo",
            "cursor-hook-shim",
            join(repo, ".cursor", "helpers", "plexer-hooks.cjs"),
            "Cursor hook shim",
        ),
        hookTarget("cursor", "repo", "cursor-hooks", join(repo, ".cursor", "hooks.json"), "Cursor hook entries"),
    ];
}

export function installCursorHooks(repo) {
    if (!repo) return [];
    const shimPath = join(repo, ".cursor", "helpers", "plexer-hooks.cjs");
    const shimExpr = `${CURSOR_PROJECT_EXPR}/.cursor/helpers/plexer-hooks.cjs`;
    return [
        writeOwned("cursor-hook-shim", shimPath, hooksShim(claudeDistDir()), 0o755),
        upsertGroupedHookEvents(
            "cursor-hooks",
            join(repo, ".cursor", "hooks.json"),
            CURSOR_HOOK_DEFS,
            (d) => ({
                command: formatFastHostHookCommand(shimExpr, d.sub, {
                    portable: true,
                    projectDirExpr: CURSOR_PROJECT_EXPR,
                }),
                timeout: d.timeout,
            }),
            (root) => {
                if (root.version === undefined) root.version = 1;
            },
        ),
    ];
}
