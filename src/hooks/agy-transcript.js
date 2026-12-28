import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { resetSessionForCompaction } from "../util/session.js";
import { tryCloseSync } from "../util/fs.js";
import { unquoteArg } from "../util/spans.js";
import { EDIT_TOOL_RE } from "./tool-names.js";

let cachedSkillRoots = null;
let cachedSkillRootsHome = null;
const FULL_HYDRATE_CHUNK_BYTES = 65536;
const FULL_HYDRATE_MAX_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 4 * 1024 * 1024;
const COLD_TAIL_THRESHOLD_BYTES = 256 * 1024;
const COLD_TAIL_MIN_SCAN_BYTES = 128 * 1024;
const STEP_INDEX_RE = /"step_index"\s*:\s*(\d+)/;
const SKIPPABLE_HEADER_RE =
    /"(?:type|role)"\s*:\s*"(?:TOOL_RESPONSE|TOOL_RESULT|tool|function|COMMAND_STATUS|VIEW_FILE|FIND_BY_NAME|GREP_SEARCH|RUN_COMMAND|CODE_ACTION)"/i;
const RELEVANT_TOOL_OR_PROMPT_RE = /"(?:tool_calls|toolCalls|toolCall|tool_use|user_input|userPrompt)"/;

function skillTargetRoots() {
    const home = homedir();
    if (cachedSkillRoots && cachedSkillRootsHome === home) return cachedSkillRoots;
    const roots = new Set(),
        homeNorm = home.replace(/\\/g, "/");
    const addRoot = (p) => {
        if (p && p !== "/" && p !== homeNorm) roots.add(p);
    };
    const safeReal = (p) => {
        try {
            return realpathSync(p).replace(/\\/g, "/");
        } catch {
            return null;
        }
    };
    for (const base of [
        join(home, ".gemini", "skills"),
        join(home, ".claude", "skills"),
        join(home, ".agents", "skills"),
    ]) {
        addRoot(safeReal(base));
        let names = [];
        try {
            names = readdirSync(base);
        } catch {
            /* ignore */
        }
        for (const name of names) {
            const rt = safeReal(join(base, name));
            if (rt) addRoot(rt);
        }
    }
    cachedSkillRootsHome = home;
    return (cachedSkillRoots = [...roots]);
}

export const normalizePromptKey = (text) =>
    String(text ?? "")
        .replace(/\s+/g, " ")
        .trim();

export function isIgnoredTouchedPath(p, workspaceRoot = null) {
    if (typeof p !== "string" || !p || !isAbsolute(p)) return true;
    const norm = p.replace(/\\/g, "/");
    if (/\/(?:\.gemini|\.agents|\.claude|\.codex)(?:\/|$)/.test(norm)) return true;
    const wsNorm = typeof workspaceRoot === "string" ? workspaceRoot.replace(/\\/g, "/") : "";
    return skillTargetRoots().some(
        (root) =>
            (norm === root || norm.startsWith(`${root}/`)) &&
            (!wsNorm || !(wsNorm === root || wsNorm.startsWith(`${root}/`))),
    );
}

export function extractPathsFromText(raw, sessionState) {
    if (typeof raw !== "string" || !raw) return;
    for (const m of raw.matchAll(/@\[([^\]]+)\]/g))
        if (m[1] && !isIgnoredTouchedPath(m[1])) sessionState.lastTouchedPath = m[1];
    for (const m of raw.matchAll(/(?:`|["'\s]|^)(\/(?:home|tmp|var|opt|srv|Users|private\/tmp)\/[A-Za-z0-9._/-]+)/g)) {
        const cand = m[1].replace(/[.,;:!?)'"`]+$/, "");
        if (!isIgnoredTouchedPath(cand) && existsSync(cand)) sessionState.lastTouchedPath = cand;
    }
}

function extractPathsFromEntry(obj, sessionState) {
    if (!obj || typeof obj !== "object") return;
    const calls = [
        ...(obj.tool_calls ?? []),
        ...(obj.toolCalls ?? []),
        ...(obj.toolCall ? [obj.toolCall] : []),
        ...(obj.tool_use ? [obj.tool_use] : []),
    ];
    for (const call of calls) {
        const name = String(call?.name ?? call?.tool ?? call?.function?.name ?? "");
        let args = call?.args ?? call?.arguments ?? call?.input ?? call?.function?.arguments ?? {};
        if (typeof args === "string") {
            try {
                args = JSON.parse(args);
            } catch {
                args = {};
            }
        }
        for (const key of ["Path", "TargetFile", "AbsolutePath", "Cwd", "SearchPath", "DirectoryPath"]) {
            const p = unquoteArg(args?.[key]);
            if (!p || isIgnoredTouchedPath(p)) continue;
            sessionState.lastTouchedPath = p;
            if ((key === "Path" || key === "TargetFile") && EDIT_TOOL_RE.test(name)) {
                sessionState.lastEditedFile = p;
                sessionState.editedInPrompt = true;
            }
        }
    }
}

const modelTokens = (raw) =>
    String(raw ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
const modelDisplayMatchesId = (lbl, id) => {
    const a = new Set(modelTokens(lbl)),
        b = modelTokens(id);
    return a.size > 0 && b.length > 0 && b.every((t) => a.has(t));
};

export function extractMetadataContext(raw, sessionState) {
    if (typeof raw !== "string" || !raw || !sessionState || typeof sessionState !== "object") return;
    const meta = /<ADDITIONAL_METADATA>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>|$)/i.exec(raw)?.[1];
    if (meta) extractPathsFromText(meta, sessionState);
    const settings = /<USER_SETTINGS_CHANGE>([\s\S]*?)(?:<\/USER_SETTINGS_CHANGE>|$)/i.exec(raw)?.[1];
    const ms = settings && /`Model Selection`\s+from\s+([^\n]+?)\s+to\s+([^\n.]+)/i.exec(settings);
    if (!ms?.[2]) return;
    const fromModel = ms[1].trim(),
        targetModel = ms[2].trim();
    if (/orchestrator/i.test(targetModel)) {
        sessionState.isOrchestratorModel = true;
        if (!sessionState.orchestratorPhase) sessionState.orchestratorPhase = "plan";
    } else if (!/^none$/i.test(fromModel)) {
        const known =
            modelDisplayMatchesId(targetModel, sessionState.plannerModel) ||
            modelDisplayMatchesId(targetModel, sessionState.executorModel);
        if (/orchestrator/i.test(fromModel) || (sessionState.isOrchestratorModel && !known)) {
            Object.assign(sessionState, {
                isOrchestratorModel: false,
                orchestratorPhase: null,
                plannerModel: null,
                executorModel: null,
            });
        }
    }
}

export function stripUserRequestTags(text) {
    const m = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|<ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>|$)/i.exec(text);
    return (m ? m[1] : text).trim();
}

function extractRawTextContent(parsed) {
    const raw =
        parsed?.content ?? parsed?.text ?? parsed?.user_input ?? parsed?.userPrompt ?? parsed?.message?.content ?? "";
    return Array.isArray(raw)
        ? raw.map((c) => (typeof c === "string" ? c : (c?.text ?? ""))).join("\n")
        : typeof raw === "string"
          ? raw
          : "";
}

const isDirectUserRole = (parsed) => {
    const role = parsed?.role ?? parsed?.type ?? parsed?.author ?? parsed?.message?.role;
    return (
        role === "user" ||
        role === "human" ||
        role === "USER_INPUT" ||
        Boolean(parsed?.user_input || parsed?.userPrompt)
    );
};

function parseSubagentMsg(parsed, sessionState, mutate = true) {
    if (sessionState?.hasDirectUserInput) return "";
    if (
        String(parsed?.source ?? "").toUpperCase() !== "SYSTEM" ||
        String(parsed?.type ?? "").toUpperCase() !== "SYSTEM_MESSAGE"
    )
        return "";
    const text = extractRawTextContent(parsed);
    const m = text.includes("[Message]") && /\[Message\]([^\n]*?)\bcontent=([\s\S]*)$/i.exec(text);
    if (!m?.[2]) return "";
    const sender = /\bsender=([^\s]+)/i.exec(m[1] ?? "")?.[1] ?? "";
    if (sender && /\/task-\d+\b|(?:^|\/)(?:schedule|cron|timer)\b/i.test(sender)) return "";
    if (
        (sessionState?.lastUserPrompt || sessionState?.lastProcessedPrompt) &&
        (!sessionState.subagentSenderId || !sender || sender !== sessionState.subagentSenderId)
    )
        return "";
    const cleaned = m[2].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
    if (!cleaned || /^(?:Task id "|\[plan review(?:\s+due)?\])/i.test(cleaned)) return "";
    if (mutate && sessionState && !sessionState.subagentSenderId && sender) sessionState.subagentSenderId = sender;
    return cleaned;
}

const entryKey = (entry) => (entry?.step_index === undefined ? null : `${entry.step_index}:${entry.type ?? ""}`);

/** Up to `length` bytes from `position` on, fewer when the file ends before. */
function readBytes(fd, position, length) {
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
        const n = readSync(fd, buf, total, length - total, position + total);
        if (n <= 0) break;
        total += n;
    }
    return buf.subarray(0, total);
}

function hydrateFromFullTranscriptTail(transcriptPath, neededKeys) {
    if (!neededKeys.size || basename(transcriptPath) !== "transcript.jsonl") return new Map();
    const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
    if (!existsSync(fullPath)) return new Map();
    let fd = null;
    try {
        const size = statSync(fullPath).size;
        if (size <= 0) return new Map();
        const found = new Map(),
            remaining = new Set(neededKeys),
            neededSteps = new Set(),
            minPos = Math.max(0, size - FULL_HYDRATE_MAX_SCAN_BYTES);
        let minNeededStep = Infinity;
        for (const key of remaining) {
            const colon = key.indexOf(":");
            const stepNum = Number(colon >= 0 ? key.slice(0, colon) : key);
            if (Number.isFinite(stepNum)) {
                neededSteps.add(stepNum);
                if (stepNum < minNeededStep) minNeededStep = stepNum;
            }
        }
        let orderedBelow = 0;
        let stopEarly = false;
        const collect = (lines) => {
            for (let i = lines.length - 1; i >= 0 && remaining.size > 0; i--) {
                const raw = lines[i];
                if (!raw?.trim()) continue;
                const sm = STEP_INDEX_RE.exec(raw);
                if (!sm) continue;
                const stepNum = Number(sm[1]);
                if (!neededSteps.has(stepNum)) {
                    if (stepNum < minNeededStep && ++orderedBelow >= 8) {
                        stopEarly = true;
                        break;
                    }
                    continue;
                }
                orderedBelow = 0;
                try {
                    const o = JSON.parse(raw);
                    const key = entryKey(o);
                    if (remaining.has(key)) {
                        found.set(key, o);
                        remaining.delete(key);
                    }
                } catch {
                    /* ignore */
                }
            }
        };
        fd = openSync(fullPath, "r");
        let endPos = size,
            carry = "";
        while (endPos > minPos && remaining.size > 0 && !stopEarly) {
            const readPos = Math.max(minPos, endPos - FULL_HYDRATE_CHUNK_BYTES);
            const bytes = readBytes(fd, readPos, endPos - readPos);
            if (!bytes.length) break;
            const lines = (bytes.toString("utf8") + carry).split("\n");
            carry = readPos > 0 ? (lines.shift() ?? "") : "";
            collect(lines);
            endPos = readPos;
        }
        if (remaining.size > 0 && !stopEarly && endPos === 0 && carry.trim()) collect([carry]);
        return found;
    } catch {
        return new Map();
    } finally {
        if (fd !== null) tryCloseSync(fd);
    }
}

export function capturePreCompactionTargets(sessionState) {
    if (!sessionState || typeof sessionState !== "object") return [];
    const raw = [
        ...(Array.isArray(sessionState.postCompactAnchorFiles) ? sessionState.postCompactAnchorFiles : []),
        ...(Array.isArray(sessionState.planTargetFiles) ? sessionState.planTargetFiles : []),
        sessionState.lastEditedFile,
        sessionState.lastReadRelFile,
    ];
    const out = [],
        seen = new Set();
    for (const item of raw) {
        const p = typeof item === "string" ? item.trim() : "";
        if (!p || (isAbsolute(p) && isIgnoredTouchedPath(p)) || seen.has(p)) continue;
        seen.add(p);
        out.push(p);
        if (out.length >= 3) break;
    }
    sessionState.postCompactAnchorFiles = out;
    return out;
}

function applyTranscriptEntry(parsed, stepFallback, sessionState) {
    extractPathsFromEntry(parsed, sessionState);
    const stepType = String(parsed?.type ?? "").toUpperCase();
    const stepSrc = String(parsed?.source ?? "").toUpperCase();
    const explicitStep = parsed?.step_index ?? parsed?.step ?? parsed?.index;
    const hasExplicit = typeof explicitStep === "number" && Number.isFinite(explicitStep);
    const stepIdx = hasExplicit ? explicitStep : stepFallback;

    if (stepType === "CHECKPOINT") {
        if (
            !hasExplicit ||
            typeof sessionState.lastCheckpointStep !== "number" ||
            explicitStep > sessionState.lastCheckpointStep
        ) {
            resetSessionForCompaction(sessionState, { captureAnchors: capturePreCompactionTargets });
            sessionState._justCompacted = true;
            if (hasExplicit) sessionState.lastCheckpointStep = explicitStep;
        }
        return;
    }
    if (stepType === "PLANNER_RESPONSE") {
        if (sessionState.turn0Delivered === "pending" && stepIdx > (sessionState.turn0EmitStep ?? -1))
            sessionState.turn0Delivered = false;
        if (typeof sessionState.lastCheckpointStep === "number" && stepIdx > sessionState.lastCheckpointStep) {
            sessionState.postCompactAnchorFiles = [];
            sessionState.postCompactWorkingSetReady = false;
        }
        const calls = [...(parsed?.tool_calls ?? []), ...(parsed?.toolCalls ?? [])];
        const stepModel = typeof parsed?.model === "string" ? parsed.model.trim() : "";
        const hasExit = calls.some((c) => c?.name === "exit_plan_mode" || c?.name === "ExitPlanMode");
        const hasEnter = calls.some((c) => c?.name === "enter_plan_mode" || c?.name === "EnterPlanMode");
        if (hasExit || hasEnter) {
            sessionState.isOrchestratorModel = true;
            sessionState.orchestratorPhase = hasExit ? "execute" : "plan";
            if (stepModel) sessionState[hasExit ? "plannerModel" : "executorModel"] = stepModel;
        }
        if (stepModel) {
            if (
                sessionState.isOrchestratorModel &&
                sessionState.orchestratorPhase === "execute" &&
                sessionState.plannerModel &&
                !hasExit
            ) {
                if (stepModel !== sessionState.plannerModel && !hasEnter) sessionState.executorModel = stepModel;
                else if (
                    sessionState.executorModel &&
                    stepModel === sessionState.plannerModel &&
                    stepModel !== sessionState.executorModel
                )
                    sessionState.orchestratorPhase = "plan";
            }
        }
        return;
    }
    if (stepSrc === "SYSTEM_SDK") {
        const sdkText = extractRawTextContent(parsed);
        if (sdkText.includes("[plexer]") && stepIdx >= (sessionState.turn0EmitStep ?? -1))
            sessionState.turn0Delivered = true;
        if (sdkText.includes("[plexer] post-compaction working-set anchor")) {
            sessionState.postCompactAnchorFiles = [];
            sessionState.postCompactWorkingSetReady = false;
        }
        return;
    }
    if (stepType === "SYSTEM_MESSAGE" || stepSrc === "SYSTEM") {
        if (/\[plan review(?:\s+due)?\]/i.test(extractRawTextContent(parsed))) {
            Object.assign(sessionState, { isOrchestratorModel: true, orchestratorPhase: "plan" });
            return;
        }
    }
    const subagentMsg = parseSubagentMsg(parsed, sessionState, true);
    if (!subagentMsg && (stepType === "SYSTEM_MESSAGE" || stepSrc === "SYSTEM" || !isDirectUserRole(parsed))) return;
    const rawText = subagentMsg || extractRawTextContent(parsed);
    if (!subagentMsg) {
        sessionState.hasDirectUserInput = true;
        extractMetadataContext(rawText, sessionState);
    }
    const cleaned = subagentMsg || stripUserRequestTags(rawText);
    if (!cleaned) return;
    const normCleaned = normalizePromptKey(cleaned),
        normPrev = normalizePromptKey(sessionState.lastUserPrompt);
    const truncPrefix =
        parsed?.truncated_fields?.includes("content") &&
        normPrev.length > normCleaned.length &&
        normPrev.startsWith(normCleaned);
    if (!truncPrefix) sessionState.lastUserPrompt = cleaned;
    sessionState.lastUserStep = stepIdx;
    extractPathsFromText(cleaned, sessionState);
}

/** Skips large tool-output lines that `applyTranscriptEntry` ignores, avoiding JSON.parse on big blobs. */
function isSkippableTranscriptLine(line) {
    if (line.length <= 512) return false;
    return SKIPPABLE_HEADER_RE.test(line.slice(0, 320)) && !RELEVANT_TOOL_OR_PROMPT_RE.test(line);
}

function trimPartialTailChunk(bytes, readPos, defaultOffset) {
    const lastNl = bytes.lastIndexOf(0x0a);
    if (lastNl < 0 || lastNl + 1 >= bytes.length) return { chunkBytes: bytes, nextOffset: defaultOffset };
    const tailStr = bytes.toString("utf8", lastNl + 1).trim();
    if (tailStr) {
        try {
            JSON.parse(tailStr);
            return { chunkBytes: bytes, nextOffset: defaultOffset };
        } catch {
            /* partial trailing line */
        }
    }
    return { chunkBytes: bytes.subarray(0, lastNl + 1), nextOffset: readPos + lastNl + 1 };
}

function collectTailLines(lines, state) {
    for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i]?.trim();
        if (!trimmed) continue;
        if (isSkippableTranscriptLine(trimmed)) {
            state.lineCount += 1;
            continue;
        }
        try {
            const entry = JSON.parse(trimmed);
            state.lineCount += 1;
            state.revEntries.push(entry);
            const type = String(entry?.type ?? "").toUpperCase();
            if (type === "CHECKPOINT") state.foundCheckpoint = true;
            if (isDirectUserRole(entry) || (type === "SYSTEM_MESSAGE" && parseSubagentMsg(entry, {}, false))) {
                state.foundPrompt = true;
            }
        } catch {
            /* skip broken line */
        }
    }
}

/** Tail-first chunked scan for cold reads of large transcripts (>256 KB), stopping once recent prompt context is found. */
function readColdTranscriptTail(path, size) {
    let fd = null;
    try {
        fd = openSync(path, "r");
        const minPos = Math.max(0, size - MAX_TRANSCRIPT_SCAN_BYTES);
        const state = { revEntries: [], lineCount: 0, foundPrompt: false, foundCheckpoint: false };
        let endPos = size;
        let nextOffset = size;
        let carry = "";
        let isTailChunk = true;
        let scannedBytes = 0;

        while (endPos > minPos) {
            const readPos = Math.max(minPos, endPos - FULL_HYDRATE_CHUNK_BYTES);
            const bytes = readBytes(fd, readPos, endPos - readPos);
            if (!bytes.length) break;
            let chunkBytes = bytes;
            if (isTailChunk) {
                isTailChunk = false;
                ({ chunkBytes, nextOffset } = trimPartialTailChunk(bytes, readPos, nextOffset));
            }
            scannedBytes += chunkBytes.length;
            const lines = (chunkBytes.toString("utf8") + carry).split("\n");
            carry = readPos > 0 ? (lines.shift() ?? "") : "";
            collectTailLines(lines, state);
            endPos = readPos;
            if (state.foundPrompt && (state.foundCheckpoint || scannedBytes >= COLD_TAIL_MIN_SCAN_BYTES)) break;
        }
        if (endPos === 0 && carry.trim()) collectTailLines([carry], state);
        state.revEntries.reverse();
        return { entries: state.revEntries, lineCount: state.lineCount, nextOffset };
    } finally {
        if (fd !== null) tryCloseSync(fd);
    }
}

/** The complete lines written since `lastOffset`, and the offset to go on from. Null when there are none. */
function readNewLines(path, lastOffset) {
    const { size } = statSync(path);
    if (size === lastOffset) return null;
    const known = lastOffset >= 0 && lastOffset < size ? lastOffset : 0;
    if (known === 0 && size > COLD_TAIL_THRESHOLD_BYTES) return readColdTranscriptTail(path, size);
    const start = Math.max(known, size - MAX_TRANSCRIPT_SCAN_BYTES);
    if (start === size) return null;
    const fd = openSync(path, "r");
    let bytes;
    try {
        bytes = readBytes(fd, start, size - start);
    } finally {
        closeSync(fd);
    }
    // After a jump ahead the first line is cut off.
    const from = start > known ? bytes.indexOf(0x0a) + 1 : 0;
    if (!bytes.length || (start > known && from === 0)) return null;
    const end = bytes.lastIndexOf(0x0a) + 1;
    if (end > from) return { text: bytes.toString("utf8", from, end), nextOffset: start + end };
    // The last line can miss its line break. It only counts when it is complete.
    const text = bytes.toString("utf8", from);
    JSON.parse(text.trim());
    return { text, nextOffset: start + bytes.length };
}

function parseJsonLines(text) {
    const entries = [];
    let lineCount = 0;
    for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (isSkippableTranscriptLine(trimmed)) {
            lineCount += 1;
            continue;
        }
        try {
            entries.push(JSON.parse(trimmed));
            lineCount += 1;
        } catch {
            /* skip the broken line */
        }
    }
    return { entries, lineCount };
}

/** The shortened entries whose full text matters: prompts of the user, or of a parent agent. */
function shortenedPromptKeys(entries, sessionState) {
    const keys = new Set();
    let { hasDirectUserInput } = sessionState;
    for (const entry of entries) {
        const type = String(entry?.type ?? "").toUpperCase(),
            source = String(entry?.source ?? "").toUpperCase();
        const isUser = isDirectUserRole(entry);
        if (
            entry?.step_index !== undefined &&
            entry.truncated_fields?.includes("content") &&
            source !== "SYSTEM_SDK" &&
            type !== "CHECKPOINT" &&
            (type === "SYSTEM_MESSAGE" || source === "SYSTEM"
                ? parseSubagentMsg(entry, { ...sessionState, hasDirectUserInput }, false)
                : isUser)
        )
            keys.add(entryKey(entry));
        if (isUser) hasDirectUserInput = true;
    }
    return keys;
}

export function parseAgyTranscript(transcriptPath, sessionState) {
    if (typeof transcriptPath !== "string" || !transcriptPath || !existsSync(transcriptPath)) return sessionState;
    try {
        const added = readNewLines(transcriptPath, sessionState.transcriptOffset ?? 0);
        if (!added) return sessionState;
        if (added.nextOffset !== sessionState.transcriptOffset) {
            Object.defineProperty(sessionState, "_dirtyTranscriptOffset", {
                value: true,
                configurable: true,
                enumerable: false,
                writable: true,
            });
        }
        sessionState.transcriptOffset = added.nextOffset;

        const parsedChunk = added.entries ? added : parseJsonLines(added.text);
        const { entries, lineCount } = parsedChunk;
        const fullEntries = hydrateFromFullTranscriptTail(transcriptPath, shortenedPromptKeys(entries, sessionState));
        const baseStep = typeof sessionState.transcriptStepSeq === "number" ? sessionState.transcriptStepSeq : 0;
        entries.forEach((entry, i) =>
            applyTranscriptEntry(fullEntries.get(entryKey(entry)) ?? entry, baseStep + i, sessionState),
        );
        sessionState.transcriptStepSeq = baseStep + lineCount;
    } catch {
        /* ignore */
    }
    return sessionState;
}
