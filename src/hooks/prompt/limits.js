/** What a search cannot know about a prompt: who sent it, and whether the user wants the repository left alone. */
import { codeNames } from "../../ask/words.js";

/** Messages an app writes itself, such as a finished background task. */
const APP_MESSAGE_RE =
    /^(?:<(?:task-notification|system-reminder|wake|SYSTEM_MESSAGE|(?:[a-z]+-)+(?:command|event|message))\b|The following is a <SYSTEM_MESSAGE>|\[plan review(?:\s+due)?\]|Another Claude session sent a message:|\[Request interrupted by user\]$)/i;
const NO_REPO_READ_RE =
    /(?:(?:^|[.!?\n]\s*)(?:please\s+)?(?:do\s+not|don['’]t|never)\s+(?:read|inspect|open|search|scan|access)\s+(?:(?:any|the|this|my|our|local|project)\s+)*(?:repo(?:sitory)?(?:\s+files?)?|codebase|source\s+files?)\b|\bwithout\s+(?:reading|inspecting|opening|searching|accessing)\s+(?:(?:any|the|this|my|our|local|project)\s+)*(?:repo(?:sitory)?(?:\s+files?)?|codebase|source\s+files?)\b)/i;
const ABOUT_THE_PROGRAM_RE = /\b(?:at\s+runtime|in\s+prod(?:uction)?|on\s+startup|from\s+disk|during\s+tests?)\b/i;
/** Host UI and meta slash commands that never want unsolicited Turn-0 code search. */
const ALWAYS_SKIP_SLASH_RE =
    /^\s*\/(?:clear|help|cost|model|status|resume|memory|swarm|learn|boost|schedule|browser|teamwork|plugin|theme|tasks|commit|review|simplify)(?=\s|$)/i;
/** Workflow slash prefixes allowed only when the trailing task explicitly names a code symbol or file path. */
const GROUNDED_ONLY_SLASH_RE = /^(?:\s*\/(?:compact|plan|grill-me)(?=\s|$))+/i;
const COMPACT_CODE_FILE_RE =
    /(?:^|[\s`'"(\[])(?:[\w@.+-]+\/)+[\w@.+-]+\.[a-z0-9]{1,8}(?=$|[\s`'")\].,:;?!])|(?:^|[\s`'"(\[])[\w@+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|java|rb|cs|cpp|c|h|hpp|swift|kt|php)(?=$|[\s`'")\].,:;?!])/i;
/** `/fix the parser` asks about the parser. A path such as /tmp/x is not a command. */
const COMMANDS_RE =
    /^(?:\/(?!(?:tmp|var|opt|etc|usr|bin|home|root|srv|mnt|private|Users)\b)[a-z][a-z0-9_-]*(?=\s|$)\s*)+/i;

export const isAppMessage = (prompt) => APP_MESSAGE_RE.test(prompt);

/**
 * Skips host UI/meta slash commands outright; allows `/compact`, `/plan`, and `/grill-me` only when followed by a
 * task that explicitly names a code symbol or file path so bare or prose-only commands abstain cleanly.
 */
export function isHostSlashCommand(prompt) {
    const raw = String(prompt ?? "");
    if (ALWAYS_SKIP_SLASH_RE.test(raw)) return true;
    const match = GROUNDED_ONLY_SLASH_RE.exec(raw);
    if (!match) return false;
    const rest = raw.slice(match[0].length).trim();
    if (!rest) return true;
    return codeNames(rest).size === 0 && !COMPACT_CODE_FILE_RE.test(rest);
}

/** "Don't read the repo" forbids it. "The server must not read source files at runtime" describes the program. */
export function forbidsRepoReads(prompt) {
    const prose = prompt.replace(/`[^`\n]+`/g, " ");
    return NO_REPO_READ_RE.test(prose) && !ABOUT_THE_PROGRAM_RE.test(prose);
}

/** The user's own words, without commands and wrappers. */
export function questionOf(prompt) {
    return prompt
        .replace(COMMANDS_RE, "")
        .replace(/^Working directory:.*$/gm, "")
        .replace(/<\/?pasted_content\b[^>]*>/gi, " ")
        .trim();
}
