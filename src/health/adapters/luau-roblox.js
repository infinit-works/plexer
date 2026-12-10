/**
 * Pluggable Roblox / Luau health traps and autofixers (`src/health/adapters/luau-roblox.js`).
 */
import { detectActiveAdapters } from "../../graph/adapters.js";
import { classifyZone } from "../store.js";

const LUAU_EXT_RE = /\.luau?$/i;
const DEPRECATED_WAIT_RE = /(?<!\bfunction\s+)(?<![.\w:])\b(wait|spawn|delay)\s*\(/g;
const INSTANCE_NEW_PARENT_RE = /\bInstance\.new\s*\(\s*["'][^"']+["']\s*,\s*[^)]+\)/g;
const UNTRACKED_CONNECT_RE = /^\s*[\w.:]+\s*:\s*Connect\s*\(/;
const PCALL_IGNORE_RE = /^\s*(?:pcall|xpcall)\s*\(/;

const isLuauFunctionDeclOffset = (line, idx) => /\bfunction\s+$/.test(line.slice(0, idx));

function isLuauCommentOrStringOffset(line, idx) {
    const before = line.slice(0, idx);
    if (before.includes("--")) return true;
    let inSingle = false, inDouble = false;
    for (let i = 0; i < before.length; i++) {
        const ch = before[i];
        if (ch === "\\" && (inSingle || inDouble)) { i++; continue; }
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle) inDouble = !inDouble;
    }
    return inSingle || inDouble;
}

export const isRobloxAdapterActive = (repoRoot, relFiles = null) => Boolean(repoRoot && detectActiveAdapters(repoRoot, relFiles).roblox);

export function checkLuauRobloxFile(filePath, content, { touchedLines = null } = {}) {
    if (!LUAU_EXT_RE.test(filePath || "") || typeof content !== "string") return [];
    const isTestZone = classifyZone(filePath) === "test";
    const findings = [];
    const lines = content.split(/\r?\n/);
    const push = (rule, severity, line, message) => findings.push({ rule, category: "slop_correctness", severity, file: filePath, line, endLine: line, symbol: null, message });

    for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1, line = lines[i], trimmed = line.trim();
        if ((touchedLines && !touchedLines.has(lineNum)) || !trimmed || trimmed.startsWith("--")) continue;
        DEPRECATED_WAIT_RE.lastIndex = 0;
        let m;
        while ((m = DEPRECATED_WAIT_RE.exec(line)) !== null) {
            if (!isLuauCommentOrStringOffset(line, m.index) && !isLuauFunctionDeclOffset(line, m.index)) {
                push("luau_deprecated_wait", "medium", lineNum, `Deprecated Roblox global \`${m[1]}()\` — use \`task.${m[1]}()\` instead.`);
                break;
            }
        }
        if (!isTestZone) {
            INSTANCE_NEW_PARENT_RE.lastIndex = 0;
            const inst = INSTANCE_NEW_PARENT_RE.exec(line);
            if (inst && !isLuauCommentOrStringOffset(line, inst.index)) {
                push("luau_instance_new_parent", "medium", lineNum, "Avoid `Instance.new(className, parent)` — set properties first, then assign `.Parent`.");
            }
            if (UNTRACKED_CONNECT_RE.test(line)) push("luau_untracked_connect", "low", lineNum, "Untracked `:Connect()` connection — store or register in Maid/Trove to prevent leaks.");
        }
        if (PCALL_IGNORE_RE.test(line)) push("luau_pcall_swallow", "high", lineNum, "Bare `pcall`/`xpcall` discards success & error result — handle failure explicitly.");
    }
    return findings;
}

function fixLuauDeprecatedTaskCalls(filePath, content, targetFindings = null) {
    if (!LUAU_EXT_RE.test(filePath || "") || typeof content !== "string") return { changed: false, content, edits: 0 };
    const targetLines = Array.isArray(targetFindings) ? new Set(targetFindings.map((f) => f.line).filter(Number.isFinite)) : null;
    if (targetLines && targetLines.size === 0) return { changed: false, content, edits: 0 };
    let edits = 0;
    const nextLines = content.split("\n").map((line, idx) => {
        if ((targetLines && !targetLines.has(idx + 1)) || !line || line.trim().startsWith("--")) return line;
        return line.replace(DEPRECATED_WAIT_RE, (full, fnName, offset) => {
            if (isLuauCommentOrStringOffset(line, offset) || isLuauFunctionDeclOffset(line, offset)) return full;
            edits++;
            return `task.${fnName}(`;
        });
    });
    return edits > 0 ? { changed: true, content: nextLines.join("\n"), edits } : { changed: false, content, edits: 0 };
}

export const LUAU_ROBLOX_FIXERS = Object.freeze([
    { id: "luau-wait", rule: "luau_deprecated_wait", description: "Replace deprecated Roblox wait()/spawn()/delay() with task.*()", applyFile: fixLuauDeprecatedTaskCalls },
]);
