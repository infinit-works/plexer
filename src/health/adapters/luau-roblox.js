/**
 * Pluggable Roblox / Luau health traps and autofixers (`src/health/adapters/luau-roblox.js`).
 */
import { detectActiveAdapters } from "../../graph/adapters.js";
import { buildLuauCodeMask } from "../detectors.js";
import { classifyZone } from "../store.js";

const LUAU_EXT_RE = /\.luau?$/i;
const DEPRECATED_WAIT_RE = /(?<!\bfunction\s+)(?<![.\w:])\b(wait|spawn|delay)\s*\(/g;
const INSTANCE_NEW_PARENT_RE = /\bInstance\.new\s*\(\s*["'][^"']+["']\s*,\s*[^)]+\)/g;
const UNTRACKED_CONNECT_RE = /^\s*[\w.:]+\s*:\s*Connect\s*\(/;
const PCALL_IGNORE_RE = /^\s*(?:pcall|xpcall)\s*\(/;
const PREV_LINE_ASSIGNS_RE = /(?:=|,|\(|\b(?:return|and|or|not))\s*$/;

const isLuauFunctionDeclOffset = (line, idx) => /\bfunction\s+$/.test(line.slice(0, idx));

export const isRobloxAdapterActive = (repoRoot, relFiles = null) =>
    Boolean(repoRoot && detectActiveAdapters(repoRoot, relFiles).roblox);

export function checkLuauRobloxFile(filePath, content, { touchedLines = null } = {}) {
    if (!LUAU_EXT_RE.test(filePath || "") || typeof content !== "string") return [];
    const isTestZone = classifyZone(filePath) === "test";
    const findings = [];
    const { codeOnly, noComments } = buildLuauCodeMask(content);
    const codeLines = codeOnly.split(/\r?\n/);
    const rawLines = noComments.split(/\r?\n/);
    const push = (rule, severity, line, message) =>
        findings.push({
            rule,
            category: "slop_correctness",
            severity,
            file: filePath,
            line,
            endLine: line,
            symbol: null,
            message,
        });

    let prevNonEmptyCode = "";
    for (let i = 0; i < codeLines.length; i++) {
        const lineNum = i + 1;
        const codeLine = codeLines[i];
        const rawLine = rawLines[i] ?? codeLine;
        const trimmedCode = codeLine.trim();
        if (!touchedLines || touchedLines.has(lineNum)) {
            if (trimmedCode) {
                DEPRECATED_WAIT_RE.lastIndex = 0;
                let m;
                while ((m = DEPRECATED_WAIT_RE.exec(codeLine)) !== null) {
                    if (!isLuauFunctionDeclOffset(codeLine, m.index)) {
                        push(
                            "luau_deprecated_wait",
                            "medium",
                            lineNum,
                            `Deprecated Roblox global \`${m[1]}()\` — use \`task.${m[1]}()\` instead.`,
                        );
                    }
                }
                if (!isTestZone) {
                    INSTANCE_NEW_PARENT_RE.lastIndex = 0;
                    const instM = INSTANCE_NEW_PARENT_RE.exec(rawLine);
                    if (instM && codeLine.slice(instM.index, instM.index + 8) === "Instance") {
                        push(
                            "luau_instance_new_parent",
                            "medium",
                            lineNum,
                            "Avoid `Instance.new(className, parent)` — set properties first, then assign `.Parent`.",
                        );
                    }
                    if (UNTRACKED_CONNECT_RE.test(codeLine))
                        push(
                            "luau_untracked_connect",
                            "low",
                            lineNum,
                            "Untracked `:Connect()` connection — store or register in Maid/Trove to prevent leaks.",
                        );
                }
                if (PCALL_IGNORE_RE.test(codeLine) && !PREV_LINE_ASSIGNS_RE.test(prevNonEmptyCode)) {
                    push(
                        "luau_pcall_swallow",
                        "high",
                        lineNum,
                        "Bare `pcall`/`xpcall` discards success & error result — handle failure explicitly.",
                    );
                }
            }
        }
        if (trimmedCode) prevNonEmptyCode = trimmedCode;
    }
    return findings;
}

function fixLuauDeprecatedTaskCalls(filePath, content, targetFindings = null) {
    if (!LUAU_EXT_RE.test(filePath || "") || typeof content !== "string") return { changed: false, content, edits: 0 };
    const targetLines = Array.isArray(targetFindings)
        ? new Set(targetFindings.map((f) => f.line).filter(Number.isFinite))
        : null;
    if (targetLines && targetLines.size === 0) return { changed: false, content, edits: 0 };
    const codeLines = buildLuauCodeMask(content).codeOnly.split(/\r?\n/);
    let edits = 0;
    const nextLines = content.split("\n").map((line, idx) => {
        if ((targetLines && !targetLines.has(idx + 1)) || !line) return line;
        const codeLine = codeLines[idx] ?? "";
        if (!codeLine.trim()) return line;
        return line.replace(DEPRECATED_WAIT_RE, (full, fnName, offset) => {
            if (isLuauFunctionDeclOffset(codeLine, offset) || codeLine.slice(offset, offset + fnName.length) !== fnName)
                return full;
            edits++;
            return `task.${fnName}(`;
        });
    });
    return edits > 0 ? { changed: true, content: nextLines.join("\n"), edits } : { changed: false, content, edits: 0 };
}

export const LUAU_ROBLOX_FIXERS = Object.freeze([
    {
        id: "luau-wait",
        rule: "luau_deprecated_wait",
        description: "Replace deprecated Roblox wait()/spawn()/delay() with task.*()",
        semanticWarning:
            "task.wait()/task.spawn()/task.delay() differ from legacy globals in return values and scheduling (60Hz vs 30Hz; immediate vs deferred). Verify behavior.",
        applyFile: fixLuauDeprecatedTaskCalls,
    },
]);
