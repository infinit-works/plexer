import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { resetSessionForCompaction } from "./session.js";
import { tryCloseSync } from "../util/fs.js";
import { unquoteArg } from "../util/spans.js";
import { EDIT_TOOL_RE } from "./tool-names.js";

let cachedSkillRoots = null;
let cachedSkillRootsHome = null;
const FULL_HYDRATE_CHUNK_BYTES = 65536;
const FULL_HYDRATE_MAX_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 4 * 1024 * 1024;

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

function hydrateFromFullTranscriptTail(transcriptPath, neededKeys) {
    if (!neededKeys?.size || basename(transcriptPath) !== "transcript.jsonl") return new Map();
    const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
    if (!existsSync(fullPath)) return new Map();
    let fd = null;
    try {
        const size = statSync(fullPath).size;
        if (size <= 0) return new Map();
        const found = new Map(),
            remaining = new Set(neededKeys),
            minPos = Math.max(0, size - FULL_HYDRATE_MAX_SCAN_BYTES);
        const collect = (lines) => {
            for (let i = lines.length - 1; i >= 0 && remaining.size > 0; i--) {
                const raw = lines[i];
                if (!raw?.trim() || !raw.includes('"step_index"')) continue;
                try {
                    const o = JSON.parse(raw);
                    const key = o?.step_index !== undefined ? `${o.step_index}:${o.type ?? ""}` : "";
                    if (key && remaining.has(key)) {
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
        while (endPos > minPos && remaining.size > 0) {
            const readPos = Math.max(minPos, endPos - FULL_HYDRATE_CHUNK_BYTES);
            const len = endPos - readPos,
                buf = Buffer.allocUnsafe(len);
            let total = 0;
            while (total < len) {
                const n = readSync(fd, buf, total, len - total, readPos + total);
                if (n <= 0) break;
                total += n;
            }
            if (!total) break;
            const lines = (buf.subarray(0, total).toString("utf8") + carry).split("\n");
            carry = readPos > 0 ? (lines.shift() ?? "") : "";
            collect(lines);
            endPos = readPos;
        }
        if (remaining.size > 0 && endPos === 0 && carry.trim()) collect([carry]);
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

export function parseAgyTranscript(transcriptPath, sessionState) {
    if (typeof transcriptPath !== "string" || !transcriptPath || !existsSync(transcriptPath)) return sessionState;
    try {
        const size = statSync(transcriptPath).size;
        let offset = sessionState.transcriptOffset ?? 0;
        if (size < offset || offset < 0) offset = 0;
        if (size === offset) return sessionState;
        const skippedHead = size - offset > MAX_TRANSCRIPT_SCAN_BYTES;
        if (skippedHead) offset = size - MAX_TRANSCRIPT_SCAN_BYTES;
        const readLen = size - offset;
        const fd = openSync(transcriptPath, "r");
        const chunks = [];
        let bytesRead = 0;
        try {
            const chunk = Buffer.alloc(Math.min(FULL_HYDRATE_CHUNK_BYTES, readLen));
            while (bytesRead < readLen) {
                const want = Math.min(chunk.length, readLen - bytesRead);
                const n = readSync(fd, chunk, 0, want, offset + bytesRead);
                if (n <= 0) break;
                chunks.push(Buffer.from(chunk.subarray(0, n)));
                bytesRead += n;
            }
        } finally {
            closeSync(fd);
        }
        if (!bytesRead) return sessionState;
        const rawSlice = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytesRead);
        let sliceStart = 0;
        if (skippedHead) {
            const firstNl = rawSlice.indexOf(0x0a);
            if (firstNl === -1) return sessionState;
            sliceStart = firstNl + 1;
        }
        const boundedSlice = sliceStart > 0 ? rawSlice.subarray(sliceStart) : rawSlice;
        const lastNl = boundedSlice.lastIndexOf(0x0a);
        let processable, consumed;
        if (lastNl !== -1) {
            processable = boundedSlice.subarray(0, lastNl + 1).toString("utf8");
            consumed = sliceStart + lastNl + 1;
        } else {
            processable = boundedSlice.toString("utf8");
            JSON.parse(processable.trim());
            consumed = bytesRead;
        }
        const nextOffset = offset + consumed;
        if (nextOffset !== sessionState.transcriptOffset) {
            Object.defineProperty(sessionState, "_dirtyTranscriptOffset", {
                value: true,
                configurable: true,
                enumerable: false,
                writable: true,
            });
        }
        sessionState.transcriptOffset = nextOffset;

        const parsedEntries = [],
            neededKeys = new Set();
        const hydrationState = {
            hasDirectUserInput: Boolean(sessionState.hasDirectUserInput),
            lastUserPrompt: sessionState.lastUserPrompt,
            lastProcessedPrompt: sessionState.lastProcessedPrompt,
            subagentSenderId: sessionState.subagentSenderId,
        };
        for (const line of processable.split("\n")) {
            if (!line.trim()) continue;
            let parsed;
            try {
                parsed = JSON.parse(line);
            } catch {
                continue;
            }
            const st = String(parsed?.type ?? "").toUpperCase(),
                ss = String(parsed?.source ?? "").toUpperCase();
            if (
                parsed?.step_index !== undefined &&
                parsed?.truncated_fields?.includes("content") &&
                ss !== "SYSTEM_SDK" &&
                st !== "CHECKPOINT"
            ) {
                const need =
                    st === "SYSTEM_MESSAGE" || ss === "SYSTEM"
                        ? Boolean(!hydrationState.hasDirectUserInput && parseSubagentMsg(parsed, hydrationState, false))
                        : isDirectUserRole(parsed);
                if (need) neededKeys.add(`${parsed.step_index}:${parsed.type ?? ""}`);
            }
            if (isDirectUserRole(parsed)) hydrationState.hasDirectUserInput = true;
            parsedEntries.push(parsed);
        }
        const fullMap = neededKeys.size ? hydrateFromFullTranscriptTail(transcriptPath, neededKeys) : null;
        const baseStep = typeof sessionState.transcriptStepSeq === "number" ? sessionState.transcriptStepSeq : 0;
        for (let i = 0; i < parsedEntries.length; i++) {
            const p = parsedEntries[i];
            applyTranscriptEntry(
                (fullMap && p?.step_index !== undefined ? fullMap.get(`${p.step_index}:${p.type ?? ""}`) : null) ?? p,
                baseStep + i,
                sessionState,
            );
        }
        sessionState.transcriptStepSeq = baseStep + parsedEntries.length;
    } catch {
        /* ignore */
    }
    return sessionState;
}
