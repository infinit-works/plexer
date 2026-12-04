/**
 * 20-Dimension Blind Subjective Review engine:
 * - `--prepare`: builds `review_packet_blind.json` with Holistic Context, synthesized Concerns,
 *   5 thematic batches across 20 dimensions, and per-language review overrides (including Luau/Roblox).
 * - `--merge`: merges `batch-*.raw.txt` subagent outputs into a unified payload.
 * - `--import`: fail-closed validator & importer supporting Two-Phase judgments (`dimension_judgment`),
 *   evolving codebase insights (`context_updates`), `dismissed_concerns`, anti-gaming target-anchor
 *   reset, import guards, and review coverage/staleness tracking (`detectReviewCoverage`).
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { computeInDegree } from "../context/symbol-query.js";
import { readJson, writeJsonAtomic } from "../util/state.js";
import { buildHolisticContext, cleanupStaleDismissals, generateConcerns } from "./concerns.js";
import {
    ATTEST_BLIND_REVIEW_EXAMPLE,
    BLIND_PACKET_FILE,
    DEFAULT_TARGET_STRICT_SCORE,
    DIMENSION_BATCHES,
    ISSUE_STATUS,
    QUERY_FILE,
    REVIEWER_PERSONAS,
    SUBJECTIVE_DIMENSIONS,
    normalizeDimensionKey,
} from "./constants.js";
import { buildDimensionPromptsForLangs, buildReviewSystemPrompt } from "./dimensions.js";
import { emptyLivingPlan, healthDir, isTriageStale, loadLivingPlan, mintIssueId } from "./state.js";
import { SCORED_ZONES } from "./zones.js";

export { REVIEWER_PERSONAS };

function queryFilePath(contextDir) {
    return join(healthDir(contextDir), QUERY_FILE);
}

function blindPacketFilePath(contextDir) {
    return join(healthDir(contextDir), BLIND_PACKET_FILE);
}

function collectStaleSubjectiveDimensions(state) {
    const staleDimensions = [];
    for (const [k, v] of Object.entries(state.subjective_assessments || {})) {
        if (!v || typeof v !== "object" || !v.stale) continue;
        const norm = normalizeDimensionKey(k);
        if (norm && !staleDimensions.includes(norm)) staleDimensions.push(norm);
    }
    return staleDimensions;
}

function checkHolisticAgeOrDrift(holistic, totalProdFiles, maxAgeDays) {
    if (holistic?.reviewed_at) {
        const reviewedMs = Date.parse(holistic.reviewed_at);
        if (Number.isFinite(reviewedMs)) {
            const ageDays = Math.floor((Date.now() - reviewedMs) / (1000 * 60 * 60 * 24));
            if (ageDays > maxAgeDays) {
                return {
                    status: "stale_age",
                    stale: true,
                    stale_dimensions: [],
                    age_days: ageDays,
                    reason: `Holistic review is ${ageDays} days old (> ${maxAgeDays}d) — re-review recommended`,
                };
            }
        }
    }
    if (holistic?.total_files && holistic.total_files > 0) {
        const drift = Math.abs(totalProdFiles - holistic.total_files) / holistic.total_files;
        if (drift > 0.2) {
            return {
                status: "stale_drift",
                stale: true,
                stale_dimensions: [],
                drift_ratio: Number(drift.toFixed(2)),
                reason: `Production file count drifted ${Math.round(drift * 100)}% since last review (${holistic.total_files} → ${totalProdFiles}) — re-review recommended`,
            };
        }
    }
    return null;
}

/**
 * Check whether the holistic subjective review is unassessed, stale (> `maxAgeDays`),
 * or has experienced >20% file-count drift since the last review.
 */
export function detectReviewCoverage(state, totalProdFiles, maxAgeDays = 30) {
    if (totalProdFiles <= 0) return { status: "not_applicable", stale: false, reason: null };
    const holistic = state.review_cache?.holistic;
    const hasSubjective = Object.keys(state.subjective_assessments || {}).length > 0;
    if (!holistic && !hasSubjective) {
        return {
            status: "unreviewed",
            stale: true,
            reason: "No holistic codebase review on record — run `plexer health review --prepare`",
        };
    }

    const staleDimensions = collectStaleSubjectiveDimensions(state);
    if (staleDimensions.length > 0) {
        return {
            status: "stale_dimensions",
            stale: true,
            stale_dimensions: staleDimensions,
            reason: `Subjective dimension(s) marked stale by new mechanical findings (${staleDimensions.join(", ")}) — re-review recommended`,
        };
    }
    if (maxAgeDays === 0) return { status: "fresh", stale: false, stale_dimensions: [], reason: null };

    return checkHolisticAgeOrDrift(holistic, totalProdFiles, maxAgeDays) || {
        status: "fresh", stale: false, stale_dimensions: [], reason: null,
    };
}

function buildRequiredReviewOutputSchema(sessionId, token, selectedDimIds = null) {
    const dimKeys =
        Array.isArray(selectedDimIds) && selectedDimIds.length > 0
            ? selectedDimIds
            : Object.keys(SUBJECTIVE_DIMENSIONS);
    return {
        session: { id: sessionId, token },
        assessments: Object.fromEntries(dimKeys.map((k) => [k, "<0-100 number>"])),
        dimension_judgment: {
            "<dimension_id>": {
                dimension_character: "2-3 sentences characterizing this dimension in the codebase",
                score_rationale: "2-3 sentences weighing observations against the 0-100 anchors",
                strengths: ["concrete positive pattern observed"],
            },
        },
        context_updates: {
            "<dimension_id>": {
                add: [
                    {
                        header: "Short pattern name",
                        description: "Concrete codebase characteristic",
                        positive: true,
                        settled: true,
                    },
                ],
                remove: [],
                settle: [],
            },
        },
        findings: [
            {
                dimension: "<dimension_id>",
                identifier: "short_snake_id",
                summary: "one-line defect summary",
                related_files: ["relative/path/to/file.ext"],
                evidence: ["specific code observation with line numbers"],
                suggestion: "concrete fix recommendation that reduces net complexity",
                confidence: "high|medium|low",
            },
        ],
        dismissed_concerns: [
            {
                fingerprint: "concern_...",
                reasoning: "why this mechanical concern is benign in context",
            },
        ],
    };
}

function resolveAllowedReviewBatchSet(batchesOpt) {
    if (!batchesOpt) return null;
    const rawList = Array.isArray(batchesOpt) ? batchesOpt.join(",") : String(batchesOpt);
    const nums = rawList.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1);
    return nums.length > 0 ? new Set(nums) : null;
}

function resolveAllowedReviewDimSet(state, opts) {
    if (opts.dimensions) {
        const rawList = Array.isArray(opts.dimensions) ? opts.dimensions.join(",") : String(opts.dimensions);
        const dims = rawList.split(",").map((s) => normalizeDimensionKey(s)).filter((d) => Boolean(SUBJECTIVE_DIMENSIONS[d]));
        return dims.length > 0 ? new Set(dims) : null;
    }
    if (!opts.staleOnly) return null;
    const subAssess = state.subjective_assessments || {};
    const staleOrUnassessed = Object.keys(SUBJECTIVE_DIMENSIONS).filter((dimId) => {
        const entry = subAssess[dimId] || subAssess[SUBJECTIVE_DIMENSIONS[dimId].short_id];
        return !entry || typeof entry.score !== "number" || entry.placeholder || Boolean(entry.stale);
    });
    return new Set(staleOrUnassessed.length > 0 ? staleOrUnassessed : Object.keys(SUBJECTIVE_DIMENSIONS));
}

function resolveScopedBatches(state, dimensionPrompts, holisticContext, opts = {}) {
    const allowedBatches = resolveAllowedReviewBatchSet(opts.batches);
    const allowedDims = resolveAllowedReviewDimSet(state, opts);
    const filteredBatches = [];
    const selectedDimIds = [];

    for (const b of DIMENSION_BATCHES) {
        if (allowedBatches && !allowedBatches.has(b.batch)) continue;
        const dimsInBatch = allowedDims ? b.dimensions.filter((d) => allowedDims.has(d)) : b.dimensions;
        if (dimsInBatch.length === 0) continue;
        selectedDimIds.push(...dimsInBatch);
        const persona = REVIEWER_PERSONAS[(b.batch - 1) % REVIEWER_PERSONAS.length];
        filteredBatches.push({
            batch: b.batch,
            theme: b.theme,
            persona,
            output_file: `batch-${b.batch}.raw.txt`,
            dimensions: dimsInBatch.map((d) => dimensionPrompts[d]),
            concern_signals: dimsInBatch.includes("design_coherence") ? holisticContext.concerns : [],
        });
    }
    return { filteredBatches, selectedDimIds };
}

function buildRetrospectiveContext(state, plan) {
    const allIssues = Object.values(state?.issues || {});
    const candidates = allIssues.filter(
        (iss) =>
            iss.status === ISSUE_STATUS.FIXED ||
            iss.status === ISSUE_STATUS.AUTO_RESOLVED ||
            iss.status === ISSUE_STATUS.WONTFIX ||
            (iss.reopen_count || 0) >= 2,
    );
    candidates.sort(
        (a, b) =>
            (b.reopen_count || 0) - (a.reopen_count || 0) ||
            (b.last_seen_scan || 0) - (a.last_seen_scan || 0) ||
            String(a.id).localeCompare(String(b.id)),
    );
    const sanitizedIssues = candidates.slice(0, 25).map((iss) => ({
        id: iss.id,
        detector: iss.detector,
        dimension: iss.dimension || null,
        file: iss.file || "repo",
        identifier: iss.identifier || null,
        status: iss.status,
        reopen_count: iss.reopen_count || 0,
        summary: iss.summary,
        note: iss.note || null,
    }));
    const chronicIssues = sanitizedIssues.filter((i) => i.reopen_count >= 2);
    const policies = Array.isArray(plan?.policies) ? [...plan.policies] : [];

    return {
        recent_issues: sanitizedIssues,
        chronic_issues: chronicIssues,
        policies,
    };
}

function normalizePrepareReviewInputs(arg2, arg3, arg4, arg5, arg6) {
    let rawGraph = arg2;
    let state = arg3;
    let zoneMap = arg4;
    let readLines = arg5;
    let opts = arg6 || {};

    if (arg2 && !Array.isArray(arg2.nodes) && !Array.isArray(arg2.files) && arg2.issues) {
        state = arg2;
        const passedPlan = arg3;
        rawGraph = arg4 || { nodes: [], edges: [] };
        opts = { ...(arg5 || {}), plan: passedPlan };
        zoneMap = opts.zoneMap || new Map();
        readLines = opts.readLines || null;
    }

    const graph = Array.isArray(rawGraph?.nodes)
        ? rawGraph
        : {
              ...rawGraph,
              nodes: (rawGraph?.files || []).map((f, i) => ({
                  id: f.id ?? f.path ?? i,
                  kind: "file",
                  path: f.path,
                  lineCount: f.lineCount,
              })),
              edges: rawGraph?.edges || [],
          };
    const safeZoneMap = zoneMap instanceof Map ? zoneMap : new Map(Object.entries(zoneMap || {}));
    const inDeg = computeInDegree(graph);
    const scoredFiles = graph.nodes
        .filter((n) => n.kind === "file" && SCORED_ZONES.has(safeZoneMap.get(n.path) || "production"))
        .map((n) => ({
            path: n.path,
            inDegree: inDeg.get(n.id) || 0,
        }))
        .sort((a, b) => b.inDegree - a.inDegree || a.path.localeCompare(b.path));

    const seedFiles = scoredFiles.slice(0, 20).map((f) => f.path);
    const detectedLangs = [...(graph.languages || [])];
    if (
        scoredFiles.some((f) => /\.(luau|lua)$/i.test(f.path)) &&
        !detectedLangs.includes("luau")
    ) {
        detectedLangs.push("luau");
    }
    return { state, graph, safeZoneMap, readLines, opts, seedFiles, detectedLangs };
}

function resolveReviewDiffFiles(rootDir, diffSpec) {
    if (!rootDir || !diffSpec) return null;
    const baseRef = typeof diffSpec === "string" && diffSpec.trim() && diffSpec !== "true" ? diffSpec.trim() : null;
    const files = new Set();
    const runGitLines = (args) => {
        try {
            const out = execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
                cwd: rootDir,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            });
            for (const line of out.split("\n")) {
                const clean = line.trim().replace(/\\/g, "/").replace(/^\.\//, "");
                if (clean) files.add(clean);
            }
        } catch (err) {
            if (err && typeof err === "object" && ("status" in err || "code" in err)) return;
            throw err;
        }
    };
    if (baseRef) {
        runGitLines(["diff", "--name-only", `${baseRef}...HEAD`]);
        runGitLines(["diff", "--name-only", baseRef]);
    } else {
        runGitLines(["diff", "--name-only"]);
        runGitLines(["diff", "--name-only", "--cached"]);
    }
    runGitLines(["ls-files", "--others", "--exclude-standard"]);
    return { base: baseRef || "HEAD", files };
}

/**
 * Prepare `query.json` and `review_packet_blind.json` (stripped of score targets/history).
 */
export function prepareReview(contextDir, arg2, arg3, arg4 = null, arg5 = null, arg6 = {}) {
    const { state, graph, safeZoneMap, readLines, opts, seedFiles: baseSeedFiles, detectedLangs } =
        normalizePrepareReviewInputs(arg2, arg3, arg4, arg5, arg6);

    const rootDir = opts.rootDir || (contextDir ? dirname(contextDir) : null);
    let diffScope = null;
    let seedFiles = baseSeedFiles;
    let scopedGraph = graph;
    if (opts.diff || opts.diffFiles) {
        const diffInfo = opts.diffFiles
            ? {
                  base: typeof opts.diff === "string" ? opts.diff : "HEAD",
                  files: new Set([...opts.diffFiles].map((f) => String(f).replace(/\\/g, "/").replace(/^\.\//, ""))),
              }
            : resolveReviewDiffFiles(rootDir, opts.diff);
        if (diffInfo) {
            const scoredSet = new Set(
                graph.nodes
                    .filter((n) => n.kind === "file" && SCORED_ZONES.has(safeZoneMap.get(n.path) || "production"))
                    .map((n) => String(n.path || "").replace(/\\/g, "/").replace(/^\.\//, "")),
            );
            const matchedDiffFiles = [...diffInfo.files].filter((f) => scoredSet.has(f)).sort();
            diffScope = {
                base: diffInfo.base,
                changed_files: [...diffInfo.files].sort(),
                matched_scored_files: matchedDiffFiles,
                matched_count: matchedDiffFiles.length,
            };
            if (matchedDiffFiles.length > 0) {
                const diffSet = new Set(matchedDiffFiles);
                seedFiles = matchedDiffFiles.slice(0, 20);
                scopedGraph = {
                    ...graph,
                    nodes: (graph.nodes || []).filter((n) => !n.path || diffSet.has(String(n.path).replace(/\\/g, "/").replace(/^\.\//, ""))),
                };
            }
        }
    }

    const sessionId = `rev_${randomBytes(6).toString("hex")}`;
    const secret = randomBytes(16).toString("hex");
    const token = createHmac("sha256", secret).update(sessionId).digest("hex").slice(0, 24);

    if (!state.review_sessions) state.review_sessions = {};
    state.review_sessions[sessionId] = {
        id: sessionId,
        token,
        created_at: new Date().toISOString(),
        ...(diffScope ? { diff_scope: diffScope } : {}),
    };

    const plan = opts.plan || loadLivingPlan(contextDir);
    const dimensionPrompts = buildDimensionPromptsForLangs(detectedLangs, seedFiles);
    const systemPrompt = buildReviewSystemPrompt(detectedLangs);
    const holisticContext = buildHolisticContext(scopedGraph, state, safeZoneMap, readLines);
    const existingContexts = state.dimension_contexts || {};
    const retrospective = buildRetrospectiveContext(state, plan);
    const { filteredBatches, selectedDimIds } = resolveScopedBatches(
        state,
        dimensionPrompts,
        holisticContext,
        opts,
    );

    const blindPacket = {
        session: { id: sessionId, token },
        scan_path: state.scan_path || ".",
        languages: detectedLangs,
        ...(diffScope ? { diff_scope: diffScope, focus_files: seedFiles } : {}),
        system_prompt: systemPrompt,
        holistic_context: holisticContext,
        retrospective,
        existing_dimension_contexts: existingContexts,
        batches: filteredBatches,
        selected_dimensions: selectedDimIds,
        seed_files: seedFiles,
        required_output_schema: buildRequiredReviewOutputSchema(sessionId, token, selectedDimIds),
    };

    const bPath = blindPacketFilePath(contextDir);
    writeJsonAtomic(bPath, blindPacket, true);
    const serializedPacket = existsSync(bPath)
        ? readFileSync(bPath, "utf8")
        : JSON.stringify(blindPacket, null, 2);
    const packetSha256 = createHash("sha256").update(serializedPacket, "utf8").digest("hex");
    state.review_sessions[sessionId].packet_sha256 = packetSha256;

    const queryPayload = {
        ...blindPacket,
        packet_sha256: packetSha256,
        dimension_prompts: dimensionPrompts,
    };
    writeJsonAtomic(queryFilePath(contextDir), queryPayload, true);

    return {
        session_id: sessionId,
        token,
        packet_sha256: packetSha256,
        languages: detectedLangs,
        ...(diffScope ? { diff_scope: diffScope } : {}),
        seed_files: seedFiles,
        blind_packet_path: bPath,
        query_path: queryFilePath(contextDir),
        batches: blindPacket.batches,
        retrospective,
        selected_dimensions: selectedDimIds,
        concerns_count: holisticContext.concerns.length,
        attest_example: ATTEST_BLIND_REVIEW_EXAMPLE,
    };
}

function tryParseJsonObject(text) {
    if (!text || typeof text !== "string") return null;
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch (err) {
        if (err instanceof SyntaxError) return null;
        throw err;
    }
    return null;
}

function extractBalancedJsonObjects(text) {
    const out = [];
    let inString = false;
    let escaped = false;
    let depth = 0;
    let start = -1;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === "{") {
            if (depth === 0) start = i;
            depth += 1;
        } else if (ch === "}" && depth > 0) {
            depth -= 1;
            if (depth === 0 && start >= 0) {
                out.push(text.slice(start, i + 1));
                start = -1;
            }
        }
    }
    return out;
}

/**
 * Parse a JSON object out of a `.raw.txt` or `.json` file (stripping optional markdown code fences).
 */
export function parseReviewRawText(rawText) {
    const trimmed = String(rawText || "").trim();
    if (!trimmed) throw new Error("Empty review output; expected a JSON object");

    const direct = tryParseJsonObject(trimmed);
    if (direct) return direct;

    for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
        const obj = tryParseJsonObject(m[1].trim());
        if (obj) return obj;
    }

    for (const candidate of extractBalancedJsonObjects(trimmed)) {
        const obj = tryParseJsonObject(candidate);
        if (obj) return obj;
    }

    throw new Error("Review output did not contain a valid JSON object");
}

function tokenizeText(str) {
    return new Set(
        String(str || "")
            .toLowerCase()
            .replace(/[^a-z0-9_]+/g, " ")
            .split(/\s+/)
            .filter((t) => t.length >= 2),
    );
}

function jaccardSimilarity(setA, setB) {
    if (setA.size === 0 && setB.size === 0) return 1;
    if (setA.size === 0 || setB.size === 0) return 0;
    let inter = 0;
    for (const tok of setA) {
        if (setB.has(tok)) inter += 1;
    }
    const union = setA.size + setB.size - inter;
    return union > 0 ? inter / union : 0;
}

function findingDetailLength(f) {
    return (
        String(f?.summary || "").length +
        String(f?.suggestion || "").length +
        (Array.isArray(f?.evidence) ? f.evidence.join(" ").length : 0)
    );
}

function locateDuplicateFindingIndex(merged, item, normDim, itemFiles, itemSummaryTokens, itemCombinedTokens, similarity) {
    for (let i = 0; i < merged.length; i++) {
        const ex = merged[i];
        const exDim = normalizeDimensionKey(ex.dimension) || ex.dimension || "";
        if (exDim !== normDim) continue;
        const exFiles = Array.isArray(ex.related_files) ? ex.related_files : [];
        if (
            ex.identifier &&
            item.identifier &&
            ex.identifier === item.identifier &&
            (exFiles[0] || "") === (itemFiles[0] || "")
        ) {
            return i;
        }
        const hasFileOverlap =
            (exFiles.length === 0 && itemFiles.length === 0) ||
            exFiles.some((f) => itemFiles.includes(f));
        if (!hasFileOverlap) continue;
        const sim = Math.max(
            jaccardSimilarity(tokenizeText(ex.summary), itemSummaryTokens),
            jaccardSimilarity(tokenizeText(`${ex.summary || ""} ${ex.suggestion || ""}`), itemCombinedTokens),
        );
        if (sim >= similarity) return i;
    }
    return -1;
}

function mergeDuplicateFindingPair(existing, item, normDim, itemFiles) {
    const combinedFiles = [...new Set([...(existing.related_files || []), ...itemFiles])];
    const combinedEvidence = [
        ...new Set([
            ...(Array.isArray(existing.evidence) ? existing.evidence : []),
            ...(Array.isArray(item.evidence) ? item.evidence : []),
        ]),
    ];
    const base = findingDetailLength(item) > findingDetailLength(existing) ? item : existing;
    return {
        ...base,
        dimension: normDim || base.dimension,
        related_files: combinedFiles,
        evidence: combinedEvidence,
        merged_count: (existing.merged_count || 1) + (item.merged_count || 1),
    };
}

function deduplicateReviewFindings(rawFindings, similarity = 0.8) {
    const merged = [];
    for (const item of rawFindings) {
        if (!item || typeof item !== "object") continue;
        const normDim = normalizeDimensionKey(item.dimension) || item.dimension || "";
        const itemFiles = Array.isArray(item.related_files) ? item.related_files : [];
        const itemSummaryTokens = tokenizeText(item.summary);
        const itemCombinedTokens = tokenizeText(`${item.summary || ""} ${item.suggestion || ""}`);
        const matchedIdx = locateDuplicateFindingIndex(
            merged,
            item,
            normDim,
            itemFiles,
            itemSummaryTokens,
            itemCombinedTokens,
            similarity,
        );
        if (matchedIdx === -1) {
            merged.push({
                ...item,
                dimension: normDim || item.dimension,
                related_files: [...new Set(itemFiles)],
                evidence: Array.isArray(item.evidence) ? [...new Set(item.evidence)] : [],
                merged_count: item.merged_count || 1,
            });
        } else {
            merged[matchedIdx] = mergeDuplicateFindingPair(merged[matchedIdx], item, normDim, itemFiles);
        }
    }
    return merged;
}

const RESERVED_HEALTH_JSON_FILES = new Set([
    "state.json",
    "plan.json",
    "config.json",
    "query.json",
    "review_packet.json",
    "review_packet_blind.json",
    "merged_review.json",
]);

function resolveBatchEntriesList(filesOrDir) {
    if (Array.isArray(filesOrDir)) return filesOrDir;
    if (typeof filesOrDir !== "string") return [];
    const entries = readdirSync(filesOrDir);
    const batchMatches = entries.filter((f) => /^batch-\d+\.(?:raw\.txt|json)$/i.test(f));
    const selected =
        batchMatches.length > 0
            ? batchMatches
            : entries.filter(
                  (f) => /\.(?:raw\.txt|json)$/i.test(f) && !RESERVED_HEALTH_JSON_FILES.has(f.toLowerCase()),
              );
    return selected.sort().map((f) => join(filesOrDir, f));
}

function mergeOneDimensionJudgment(dimensionJudgment, rawDim, jVal) {
    const dim = normalizeDimensionKey(rawDim);
    if (!dim || !jVal || typeof jVal !== "object") return;
    const prev = dimensionJudgment[dim];
    if (!prev) {
        dimensionJudgment[dim] = {
            ...jVal,
            ...(Array.isArray(jVal.strengths) ? { strengths: [...jVal.strengths] } : {}),
        };
        return;
    }
    const prevChar = String(prev.dimension_character || "").trim();
    const nextChar = String(jVal.dimension_character || "").trim();
    const prevRat = String(prev.score_rationale || "").trim();
    const nextRat = String(jVal.score_rationale || "").trim();
    const strengths = [
        ...new Set([
            ...(Array.isArray(prev.strengths) ? prev.strengths : []),
            ...(Array.isArray(jVal.strengths) ? jVal.strengths : []),
        ]),
    ];
    dimensionJudgment[dim] = {
        ...prev,
        ...jVal,
        dimension_character:
            nextChar.length >= prevChar.length && nextChar
                ? jVal.dimension_character
                : prev.dimension_character || jVal.dimension_character,
        score_rationale:
            nextRat.length >= prevRat.length && nextRat
                ? jVal.score_rationale
                : prev.score_rationale || jVal.score_rationale,
        strengths,
    };
}

function mergeOneContextUpdate(contextUpdates, rawDim, uVal) {
    const dim = normalizeDimensionKey(rawDim);
    if (!dim || !uVal || typeof uVal !== "object") return;
    const prev = contextUpdates[dim];
    if (!prev) {
        contextUpdates[dim] = {
            ...uVal,
            ...(Array.isArray(uVal.add) ? { add: [...uVal.add] } : {}),
            ...(Array.isArray(uVal.remove) ? { remove: [...uVal.remove] } : {}),
            ...(Array.isArray(uVal.settle) ? { settle: [...uVal.settle] } : {}),
            ...(Array.isArray(uVal.unsettle) ? { unsettle: [...uVal.unsettle] } : {}),
        };
        return;
    }
    for (const key of ["add", "remove", "settle", "unsettle"]) {
        if (Array.isArray(prev[key]) || Array.isArray(uVal[key])) {
            prev[key] = [
                ...(Array.isArray(prev[key]) ? prev[key] : []),
                ...(Array.isArray(uVal[key]) ? uVal[key] : []),
            ];
        }
    }
}

function mergeBatchJudgmentAndContext(dimensionJudgment, contextUpdates, parsed) {
    if (parsed.dimension_judgment && typeof parsed.dimension_judgment === "object") {
        for (const [rawDim, jVal] of Object.entries(parsed.dimension_judgment)) {
            mergeOneDimensionJudgment(dimensionJudgment, rawDim, jVal);
        }
    }
    if (parsed.context_updates && typeof parsed.context_updates === "object") {
        for (const [rawDim, uVal] of Object.entries(parsed.context_updates)) {
            mergeOneContextUpdate(contextUpdates, rawDim, uVal);
        }
    }
}

/**
 * Merge `batch-*.raw.txt` files from a directory or explicit file/object list into a single review payload.
 */
function parseReviewBatchEntry(entry) {
    if (typeof entry === "object" && entry !== null) return entry;
    try {
        return parseReviewRawText(readFileSync(entry, "utf8"));
    } catch (err) {
        throw new Error(`Failed to parse review batch ${entry}: ${err.message}`);
    }
}

function accumulateBatchDimensionScores(rawScores, scoreBuckets) {
    if (!rawScores || typeof rawScores !== "object") return;
    for (const [rawDim, val] of Object.entries(rawScores)) {
        const dim = normalizeDimensionKey(rawDim);
        const num = Number(typeof val === "object" && val !== null ? val.score : val);
        if (!Number.isFinite(num)) continue;
        let arr = scoreBuckets.get(dim);
        if (!arr) {
            arr = [];
            scoreBuckets.set(dim, arr);
        }
        arr.push(num);
    }
}

export function mergeReviewBatches(arg1, arg2 = {}, arg3 = null, arg4 = null, arg5 = {}) {
    const useTailArgs = typeof arg4 === "string" || Array.isArray(arg4);
    const filesOrDir = useTailArgs ? arg4 : arg1;
    const opts = (useTailArgs ? arg5 : arg2) || {};
    const similarity = Number(opts.similarity ?? 0.8);
    const entriesList = resolveBatchEntriesList(filesOrDir);

    const scoreBuckets = new Map();
    const rawFindingsAll = [];
    const dimensionJudgment = {};
    const contextUpdates = {};
    const dismissedConcerns = [];
    let session = null;

    for (const entry of entriesList) {
        const parsed = parseReviewBatchEntry(entry);
        if (parsed.session && !session) session = parsed.session;
        accumulateBatchDimensionScores(parsed.assessments || parsed.dimensions, scoreBuckets);
        mergeBatchJudgmentAndContext(dimensionJudgment, contextUpdates, parsed);
        const batchFindings = Array.isArray(parsed.findings) ? parsed.findings : Array.isArray(parsed.issues) ? parsed.issues : [];
        rawFindingsAll.push(...batchFindings);
        if (Array.isArray(parsed.dismissed_concerns)) {
            dismissedConcerns.push(...parsed.dismissed_concerns);
        }
    }

    const assessments = {};
    for (const [dim, vals] of scoreBuckets.entries()) {
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        assessments[dim] = Number(avg.toFixed(1));
    }

    return {
        ...(session ? { session } : {}),
        assessments,
        dimension_judgment: dimensionJudgment,
        context_updates: contextUpdates,
        findings: deduplicateReviewFindings(rawFindingsAll, similarity),
        dismissed_concerns: dismissedConcerns,
    };
}

/**
 * Store per-dimension `context_updates` (`add`, `remove`, `settle`, `unsettle`) into `state.dimension_contexts`.
 */
function removeDimensionInsightsByHeader(insights, removeHeaders) {
    let changed = false;
    for (const rmHeader of removeHeaders || []) {
        if (typeof rmHeader !== "string") continue;
        const target = rmHeader.trim().toLowerCase();
        const idx = insights.findIndex((ins) => String(ins.header || "").trim().toLowerCase() === target);
        if (idx >= 0) {
            insights.splice(idx, 1);
            changed = true;
        }
    }
    return changed;
}

function upsertDimensionInsights(insights, addItems, nowIso) {
    let changed = false;
    for (const item of addItems || []) {
        if (!item || typeof item !== "object" || !item.header) continue;
        const header = String(item.header).trim();
        const key = header.toLowerCase();
        const existingIdx = insights.findIndex((ins) => String(ins.header || "").trim().toLowerCase() === key);
        if (existingIdx >= 0) {
            if (item.description) insights[existingIdx].description = String(item.description).trim();
            if (item.positive !== undefined) insights[existingIdx].positive = Boolean(item.positive);
            if (item.settled !== undefined) insights[existingIdx].settled = Boolean(item.settled);
        } else {
            insights.push({
                header,
                description: String(item.description || "").trim(),
                positive: Boolean(item.positive),
                settled: Boolean(item.settled),
                added_at: nowIso,
            });
        }
        changed = true;
    }
    return changed;
}

function updateInsightSettledState(insights, headers, settledValue) {
    let changed = false;
    for (const rawHeader of headers || []) {
        const target = String(rawHeader).trim().toLowerCase();
        const idx = insights.findIndex((ins) => String(ins.header || "").trim().toLowerCase() === target);
        if (idx >= 0 && Boolean(insights[idx].settled) !== settledValue) {
            insights[idx].settled = settledValue;
            changed = true;
        }
    }
    return changed;
}

function storeContextUpdates(state, contextUpdates, nowIso) {
    if (!contextUpdates || typeof contextUpdates !== "object") return;
    if (!state.dimension_contexts) state.dimension_contexts = {};

    for (const [rawDim, updates] of Object.entries(contextUpdates)) {
        const dimKey = normalizeDimensionKey(rawDim);
        if (!SUBJECTIVE_DIMENSIONS[dimKey] || !updates || typeof updates !== "object") continue;

        const ctx = state.dimension_contexts[dimKey] || {
            created_at: nowIso,
            updated_at: nowIso,
            stable_rounds: 0,
            insights: [],
        };
        const insights = Array.isArray(ctx.insights) ? [...ctx.insights] : [];
        let changed = removeDimensionInsightsByHeader(insights, updates.remove);
        if (upsertDimensionInsights(insights, updates.add, nowIso)) changed = true;
        if (updateInsightSettledState(insights, updates.settle, true)) changed = true;
        if (updateInsightSettledState(insights, updates.unsettle, false)) changed = true;

        ctx.insights = insights;
        if (changed) {
            ctx.updated_at = nowIso;
            ctx.stable_rounds = 0;
        } else {
            ctx.stable_rounds = (ctx.stable_rounds || 0) + 1;
        }
        state.dimension_contexts[dimKey] = ctx;
    }
}

function parseNormalizedAssessments(rawAssessments, errors) {
    const normalizedAssessments = {};
    for (const [rawDim, rawVal] of Object.entries(rawAssessments)) {
        const dim = normalizeDimensionKey(rawDim);
        if (!SUBJECTIVE_DIMENSIONS[dim]) {
            errors.push(`Unknown subjective dimension "${rawDim}"`);
            continue;
        }
        const num = Number(typeof rawVal === "object" && rawVal !== null ? rawVal.score : rawVal);
        if (!Number.isFinite(num) || num < 0 || num > 100) {
            errors.push(`Dimension "${rawDim}" score must be between 0 and 100, got ${rawVal}`);
            continue;
        }
        normalizedAssessments[dim] = num;
    }
    return normalizedAssessments;
}

function collectValidatedFindings(rawFindings, errors) {
    const validFindings = [];
    const findingsByDim = new Map();
    for (let i = 0; i < rawFindings.length; i++) {
        const f = rawFindings[i];
        const normDim = normalizeDimensionKey(f?.dimension);
        const hasRequired =
            f &&
            typeof f === "object" &&
            normDim &&
            SUBJECTIVE_DIMENSIONS[normDim] &&
            f.identifier &&
            f.summary &&
            Array.isArray(f.related_files) &&
            f.related_files.length > 0 &&
            Array.isArray(f.evidence) &&
            f.evidence.length > 0 &&
            f.suggestion;
        if (!hasRequired) {
            errors.push(
                `Finding #${i + 1} is missing required fields (dimension, identifier, summary, related_files, evidence, suggestion)`,
            );
            continue;
        }
        validFindings.push({ ...f, dimension: normDim });
        findingsByDim.set(normDim, (findingsByDim.get(normDim) || 0) + 1);
    }
    return { validFindings, findingsByDim };
}

function validateReviewPayload(rawAssessments, rawFindings, dimensionJudgment, opts) {
    const errors = [];
    const normalizedAssessments = parseNormalizedAssessments(rawAssessments, errors);
    const { validFindings, findingsByDim } = collectValidatedFindings(rawFindings, errors);
    const strictGuard = opts.strictGuard !== undefined ? Boolean(opts.strictGuard) : !opts.manualOverride;

    if (strictGuard) {
        for (const [dim, score] of Object.entries(normalizedAssessments)) {
            const hasFinding = (findingsByDim.get(dim) || 0) > 0;
            const hasJudgment = Boolean(
                dimensionJudgment[dim]?.score_rationale ||
                    dimensionJudgment[SUBJECTIVE_DIMENSIONS[dim]?.short_id]?.score_rationale,
            );
            if (score < 85 && !hasFinding && !hasJudgment) {
                errors.push(
                    `Import guard: dimension "${dim}" scored ${score} (< 85) without a defect finding or score_rationale in dimension_judgment`,
                );
            }
        }
    }

    return { errors, normalizedAssessments, validFindings };
}

const PRESERVED_TRIAGED_REVIEW_STATUSES = new Set(["false_positive", "wontfix", "deferred", "triaged_out"]);

function buildImportedReviewIssueRecord(f, id, primaryFile, prev, scanNum) {
    const keepTriaged = Boolean(prev && (PRESERVED_TRIAGED_REVIEW_STATUSES.has(prev.status) || prev.suppressed));
    const wasResolved = Boolean(prev && (prev.status === ISSUE_STATUS.FIXED || prev.status === ISSUE_STATUS.AUTO_RESOLVED));
    return {
        ...(prev || {}),
        id,
        detector: "review",
        category: "review",
        dimension: f.dimension,
        tier: "T3",
        confidence: ["high", "medium", "low"].includes(f.confidence) ? f.confidence : "medium",
        severity: f.confidence === "high" ? "high" : "medium",
        file: primaryFile,
        line: 1,
        end_line: 1,
        span: "L1-L1",
        identifier: f.identifier,
        summary: `[${SUBJECTIVE_DIMENSIONS[f.dimension]?.name || f.dimension}] ${f.summary}`,
        suggestion: f.suggestion,
        evidence: f.evidence,
        related_files: f.related_files,
        status: keepTriaged ? prev.status : "open",
        suppressed: keepTriaged ? Boolean(prev.suppressed) : false,
        verified: keepTriaged ? Boolean(prev.verified) : false,
        first_seen_scan: prev?.first_seen_scan || scanNum,
        last_seen_scan: scanNum,
        ...(wasResolved ? { reopen_count: (prev.reopen_count || 0) + 1, reopened_at_scan: scanNum } : {}),
    };
}

function storeImportedReviewFindings(state, validFindings, importedDimSet, nowIso) {
    const newFindingIds = new Set();
    let importedFindings = 0;
    const scanNum = state.scan_count || 1;

    for (const f of validFindings) {
        const primaryFile = f.related_files[0] || "repo";
        const id = mintIssueId("review", primaryFile, `${f.dimension}_${f.identifier}`);
        newFindingIds.add(id);
        state.issues[id] = buildImportedReviewIssueRecord(f, id, primaryFile, state.issues[id], scanNum);
        importedFindings += 1;
    }

    for (const [id, iss] of Object.entries(state.issues || {})) {
        if (iss.detector !== "review") continue;
        if (!importedDimSet.has(normalizeDimensionKey(iss.dimension)) || newFindingIds.has(id)) continue;
        if (iss.status === ISSUE_STATUS.OPEN) {
            iss.status = ISSUE_STATUS.AUTO_RESOLVED;
            iss.verified = true;
            iss.resolved_at = nowIso;
        } else if (iss.status === ISSUE_STATUS.UNVERIFIED_FIXED || (iss.status === ISSUE_STATUS.FIXED && iss.verified === false)) {
            iss.status = ISSUE_STATUS.FIXED;
            iss.verified = true;
            iss.verified_at = nowIso;
        }
    }
    return importedFindings;
}

function cleanDimensionJudgment(rawJudgment) {
    if (!rawJudgment || typeof rawJudgment !== "object") return null;
    return {
        dimension_character: String(rawJudgment.dimension_character || "").trim(),
        score_rationale: String(rawJudgment.score_rationale || "").trim(),
        strengths: Array.isArray(rawJudgment.strengths) ? rawJudgment.strengths.slice(0, 5).map(String) : [],
    };
}

function applyImportedDismissedConcerns(state, dismissedConcerns, nowIso) {
    if (dismissedConcerns.length === 0) return;
    if (!state.concern_dismissals) state.concern_dismissals = {};
    const concernMap = new Map(generateConcerns(state).map((c) => [c.fingerprint, c]));
    for (const d of dismissedConcerns) {
        if (!d?.fingerprint) continue;
        const matched = concernMap.get(d.fingerprint);
        state.concern_dismissals[d.fingerprint] = {
            dismissed_at: nowIso,
            reasoning: String(d.reasoning || "Dismissed during holistic review"),
            source_issue_ids: matched ? matched.source_issues : [],
        };
    }
}

function applyImportedSubjectiveAssessments(state, normalizedAssessments, dimensionJudgment, dismissedConcerns, payload, opts, nowIso) {
    if (!state.subjective_assessments) state.subjective_assessments = {};
    let importedDims = 0;
    const attested = Boolean(opts.attestedExternal || opts.manualOverride || payload.session?.id);

    for (const [dim, num] of Object.entries(normalizedAssessments)) {
        const sDef = SUBJECTIVE_DIMENSIONS[dim];
        const rawJudgment = dimensionJudgment[dim] || (sDef?.short_id ? dimensionJudgment[sDef.short_id] : null) || null;
        const cleanedJudgment = cleanDimensionJudgment(rawJudgment);
        if (sDef?.short_id && state.subjective_assessments[sDef.short_id]) {
            delete state.subjective_assessments[sDef.short_id];
        }
        state.subjective_assessments[dim] = {
            score: Number(num.toFixed(1)),
            source: "holistic",
            assessed_at: nowIso,
            stale: false,
            stale_reason: null,
            attested,
            ...(cleanedJudgment ? { judgment: cleanedJudgment } : {}),
        };
        importedDims += 1;
    }

    applyImportedDismissedConcerns(state, dismissedConcerns, nowIso);
    return importedDims;
}

function verifyPacketSha256(bPath, expectedSha, payload) {
    if (!expectedSha) return null;
    if (bPath) {
        if (!existsSync(bPath)) {
            return {
                ok: false,
                status: "error",
                reason: "tampered_packet",
                errors: [
                    "Blind review packet missing: review_packet_blind.json not found for SHA-256 provenance check.",
                ],
                message:
                    "Review import aborted: review_packet_blind.json missing for SHA-256 provenance verification.",
            };
        }
        const actualSha = createHash("sha256")
            .update(readFileSync(bPath, "utf8"), "utf8")
            .digest("hex");
        if (actualSha !== expectedSha) {
            return {
                ok: false,
                status: "error",
                reason: "tampered_packet",
                errors: [
                    `Blind review packet SHA-256 mismatch (expected ${expectedSha}, got ${actualSha}): review_packet_blind.json was modified or tampered with.`,
                ],
                message:
                    "Review import aborted: review_packet_blind.json SHA-256 digest does not match query.packet_sha256.",
            };
        }
    }

    const payloadSha = payload.packet_sha256 || payload.session?.packet_sha256;
    if (payloadSha && payloadSha !== expectedSha) {
        return {
            ok: false,
            status: "error",
            reason: "tampered_packet",
            errors: [`Payload packet_sha256 mismatch (expected ${expectedSha}, got ${payloadSha}).`],
            message:
                "Review import aborted: payload packet_sha256 does not match query.packet_sha256.",
        };
    }
    return null;
}

function verifyBlindPacketProvenance(contextDir, state, payload, opts) {
    if (opts.manualOverride) return null;
    const qPath = contextDir ? queryFilePath(contextDir) : null;
    const bPath = contextDir ? blindPacketFilePath(contextDir) : null;
    const queryObj = qPath && existsSync(qPath) ? readJson(qPath) : null;
    const explicitSessId = payload.session_id || payload.session?.id || null;
    const querySessId = queryObj?.session_id || queryObj?.session?.id || null;
    const sessId = explicitSessId || querySessId;
    const sessions = state?.review_sessions;
    const hasSessions = Boolean(sessions && Object.keys(sessions).length > 0);

    if (hasSessions && (!sessId || !sessions[sessId])) {
        return {
            ok: false,
            status: "error",
            reason: "invalid_session",
            errors: [
                `Unknown review session "${sessId || ""}" — run \`plexer health review --prepare\` first.`,
            ],
            message: `Review import aborted: unknown review session "${sessId || ""}".`,
        };
    }

    const sessEntry = sessId && sessions?.[sessId] ? sessions[sessId] : null;
    if (sessEntry) {
        if (sessEntry.used_at) {
            return {
                ok: false,
                status: "error",
                reason: "session_already_used",
                errors: [
                    `Review session "${sessId}" was already consumed at ${sessEntry.used_at}. Prepare a fresh session with \`plexer health review --prepare\`.`,
                ],
                message: `Review import aborted: session "${sessId}" has already been used.`,
            };
        }
        const providedToken = payload.session?.token || payload.token;
        if (sessEntry.token && providedToken !== sessEntry.token) {
            return {
                ok: false,
                status: "error",
                reason: "invalid_session_token",
                errors: [`Session token mismatch for review session "${sessId}".`],
                message: `Review import aborted: invalid session token for "${sessId}".`,
            };
        }
    }

    const expectedSha = queryObj?.packet_sha256 || sessEntry?.packet_sha256 || null;
    return verifyPacketSha256(bPath, expectedSha, payload);
}

function normalizeImportReviewCallArgs(arg1, arg2, arg3, arg4, arg5) {
    let state = arg1;
    let config = arg2;
    let payloadOrPath = arg3;
    let opts = arg4 || {};

    if (typeof arg1 === "string" && arg2 && typeof arg2 === "object") {
        state = arg2;
        config = arg3;
        payloadOrPath = arg4;
        opts = { ...(arg5 || {}), contextDir: arg1 };
    }

    let payload = payloadOrPath;
    if (typeof payloadOrPath === "string") {
        const raw = readFileSync(payloadOrPath, "utf8");
        payload = parseReviewRawText(raw);
    }

    if (!payload || typeof payload !== "object") {
        throw new Error("Invalid review import payload: expected JSON object");
    }
    return { state, config, payload, opts };
}

function resetTargetAnchoredAssessments(state, normalizedAssessments) {
    const resetIso = new Date().toISOString();
    if (!state.subjective_assessments || typeof state.subjective_assessments !== "object") {
        state.subjective_assessments = {};
    }
    const dimsToReset = new Set(Object.keys(normalizedAssessments));
    for (const dim of dimsToReset) {
        const sDef = SUBJECTIVE_DIMENSIONS[dim];
        if (sDef?.short_id && state.subjective_assessments[sDef.short_id]) {
            delete state.subjective_assessments[sDef.short_id];
        }
        state.subjective_assessments[dim] = {
            score: 0,
            placeholder: true,
            reset_by: "target_anchored_reset",
            updated_at: resetIso,
        };
    }
    return {
        status: "target_anchored_reset",
        errors: [
            "Anti-gaming trigger: subjective scores anchored at target/>=95 with 0 findings. Targeted dimensions reset to 0.0 placeholder — re-run blind review against review_packet_blind.json.",
        ],
        message:
            "Anti-gaming check triggered: suspicious target-anchored scores detected and reset to 0.0. Score from code evidence only.",
    };
}

function isCredibleReviewFinding(f) {
    if (!f || typeof f !== "object") return false;
    const conf = String(f.confidence || "medium").toLowerCase();
    const hasEvidence = Array.isArray(f.evidence) && f.evidence.some((e) => String(e || "").trim().length >= 6);
    const hasSubstance = String(f.summary || "").trim().length >= 25 && String(f.suggestion || "").trim().length >= 15;
    if (conf === "high") return hasSubstance;
    if (conf === "medium") return hasSubstance && hasEvidence;
    return false;
}

function hasSubstantialDimensionJudgment(dim, dimensionJudgment) {
    const sDef = SUBJECTIVE_DIMENSIONS[dim];
    const j = dimensionJudgment?.[dim] || (sDef?.short_id ? dimensionJudgment?.[sDef.short_id] : null);
    if (!j || typeof j !== "object") return false;
    const rationaleLen = String(j.score_rationale || "").trim().length;
    const charLen = String(j.dimension_character || "").trim().length;
    const hasStrengths = Array.isArray(j.strengths) && j.strengths.some((s) => String(s || "").trim().length >= 8);
    return rationaleLen >= 30 && charLen >= 25 && hasStrengths;
}

function checkTargetAnchoredImport(normalizedAssessments, validFindings, dimensionJudgment, config, opts) {
    if (opts.manualOverride) return false;
    const credibleFindings = (validFindings || []).filter(isCredibleReviewFinding);
    const targetScore = Number(config?.target_strict_score ?? DEFAULT_TARGET_STRICT_SCORE);
    const entries = Object.entries(normalizedAssessments).filter(([, v]) => Number.isFinite(v));
    if (entries.length === 0) return false;

    const scoreValues = entries.map(([, v]) => v);
    const scoreMean = scoreValues.reduce((a, b) => a + b, 0) / scoreValues.length;
    const allHaveDetailedJudgment = entries.every(([dim]) => hasSubstantialDimensionJudgment(dim, dimensionJudgment));

    // Credible findings (high/medium with code evidence) exempt non-uniformly-anchored imports,
    // whereas 1 trivial low-confidence finding cannot bypass the guard when scores hug the target.
    if (credibleFindings.length >= Math.max(1, Math.floor(entries.length / 4))) {
        return false;
    }

    if (entries.length === 1) {
        const [singleDim, val] = entries[0];
        const hasDetailed = hasSubstantialDimensionJudgment(singleDim, dimensionJudgment);
        if (val >= 98 && credibleFindings.length === 0) return true;
        if (Math.abs(val - targetScore) <= 0.5 && !hasDetailed && credibleFindings.length === 0) return true;
        // Allow genuinely clean 95-97 single-dim assessments when backed by detailed evidence judgment
        return val >= 95 && !hasDetailed;
    }

    const allExtremeHigh = scoreValues.every((v) => v >= 98);
    if (allExtremeHigh && credibleFindings.length === 0) return true;

    const allAnchoredNearTarget = scoreValues.every((v) => Math.abs(v - targetScore) <= 1.0 || v >= 98);
    if (allAnchoredNearTarget && !allHaveDetailedJudgment && credibleFindings.length === 0) return true;

    // 4+ dimensions stamped identically onto the exact target score without credible findings
    const allIdenticalToTarget =
        scoreValues.length >= 4 && scoreValues.every((v) => Math.abs(v - targetScore) <= 0.2);
    if (allIdenticalToTarget && credibleFindings.length === 0) return true;

    // 4+ dimensions clustering near target without detailed evidence judgment
    if (scoreValues.length >= 4 && Math.abs(scoreMean - targetScore) <= 1.0 && !allHaveDetailedJudgment && credibleFindings.length === 0) {
        return true;
    }

    // Genuinely clean repos scoring 95-97 WITH detailed evidence-backed rationale & character are allowed!
    const allHighWithoutEvidence = scoreValues.every((v) => v >= 95) && !allHaveDetailedJudgment && credibleFindings.length === 0;
    return allHighWithoutEvidence;
}

/**
 * Validate and import a subjective review payload into `state` (fail-closed unless `opts.allowPartial`).
 */
export function importReview(arg1, arg2, arg3, arg4 = {}, arg5 = {}) {
    const { state, config, payload, opts } = normalizeImportReviewCallArgs(arg1, arg2, arg3, arg4, arg5);
    const contextDir = opts.contextDir || null;
    const provenanceErr = verifyBlindPacketProvenance(contextDir, state, payload, opts);
    if (provenanceErr) return provenanceErr;

    const rawAssessments = payload.assessments || payload.dimensions || {};
    const rawFindings = Array.isArray(payload.findings)
        ? payload.findings
        : Array.isArray(payload.issues)
          ? payload.issues
          : [];
    const dimensionJudgment = payload.dimension_judgment || {};
    const contextUpdates = payload.context_updates || {};
    const dismissedConcerns = Array.isArray(payload.dismissed_concerns)
        ? payload.dismissed_concerns
        : [];

    const { errors, normalizedAssessments, validFindings } = validateReviewPayload(
        rawAssessments,
        rawFindings,
        dimensionJudgment,
        opts,
    );

    if (errors.length > 0 && !opts.allowPartial) {
        return {
            status: "error",
            errors,
            message: `Review import aborted (fail-closed): ${errors.join("; ")}`,
        };
    }

    if (checkTargetAnchoredImport(normalizedAssessments, validFindings, dimensionJudgment, config, opts)) {
        return resetTargetAnchoredAssessments(state, normalizedAssessments);
    }

    const nowIso = new Date().toISOString();
    const importedDims = applyImportedSubjectiveAssessments(
        state,
        normalizedAssessments,
        dimensionJudgment,
        dismissedConcerns,
        payload,
        opts,
        nowIso,
    );

    storeContextUpdates(state, contextUpdates, nowIso);

    const importedDimSet = new Set(Object.keys(normalizedAssessments));
    const importedFindings = storeImportedReviewFindings(state, validFindings, importedDimSet, nowIso);

    if (!state.review_cache) state.review_cache = {};
    if (opts.partialBatchFailure) {
        // Do NOT stamp the whole holistic cache fresh when one or more review batches failed
        const prevHolistic = state.review_cache.holistic || {};
        state.review_cache.holistic = {
            ...prevHolistic,
            partial: true,
            last_partial_at: nowIso,
            failed_batches: Number(opts.failedBatches || 1),
            dimensions_reviewed: [
                ...new Set([...(prevHolistic.dimensions_reviewed || []), ...importedDimSet]),
            ],
            total_files: Number(opts.totalProdFiles || prevHolistic.total_files || 0),
        };
    } else {
        state.review_cache.holistic = {
            reviewed_at: nowIso,
            partial: false,
            dimensions_reviewed: [...importedDimSet],
            total_files: Number(opts.totalProdFiles || state.review_cache?.holistic?.total_files || 0),
        };
    }

    const qPath = contextDir ? queryFilePath(contextDir) : null;
    const queryObj = qPath && existsSync(qPath) ? readJson(qPath) : null;
    const usedSessId =
        payload.session_id ||
        payload.session?.id ||
        queryObj?.session_id ||
        queryObj?.session?.id;
    if (usedSessId && state?.review_sessions?.[usedSessId]) {
        state.review_sessions[usedSessId].used_at = nowIso;
    }

    cleanupStaleDismissals(state);

    return {
        status: "imported",
        imported_dimensions: importedDims,
        imported_findings: importedFindings,
        errors,
    };
}

function buildBatchPromptMarkdown(prep, batchObj) {
    const dimIds = batchObj.dimensions.map((d) => d.id);
    const persona =
        batchObj.persona ||
        REVIEWER_PERSONAS[((batchObj.batch || 1) - 1) % REVIEWER_PERSONAS.length];
    const schemaSubset = {
        session: { id: prep.session_id, token: prep.token },
        assessments: Object.fromEntries(dimIds.map((d) => [d, 85])),
        dimension_judgment: Object.fromEntries(
            dimIds.map((d) => [
                d,
                {
                    dimension_character: "2-3 sentences characterizing this dimension in the codebase",
                    score_rationale: "2-3 sentences weighing observations against the 0-100 anchors",
                    strengths: ["concrete positive pattern observed"],
                },
            ]),
        ),
        findings: [
            {
                dimension: dimIds[0] || "high_level_elegance",
                identifier: "short_snake_id",
                summary: "one-line defect summary",
                related_files: ["relative/path/to/file.ext"],
                evidence: ["specific code observation with line numbers"],
                suggestion: "concrete fix recommendation",
                confidence: "high",
            },
        ],
    };

    return [
        `# Blind Codebase Review — Batch ${batchObj.batch}: ${batchObj.theme}`,
        "",
        "Score ONLY from code evidence against the rubrics and anchors below. Do NOT anchor to target thresholds.",
        "Output ONLY valid JSON matching the schema at the end of this prompt.",
        "",
        persona
            ? [
                  `## Reviewer Persona: ${persona.name}`,
                  `- **Bias**: ${persona.bias}`,
                  `- **Guiding Question**: ${persona.question}`,
                  "",
              ].join("\n")
            : "",
        prep.retrospective &&
        (prep.retrospective.recent_issues?.length > 0 || prep.retrospective.policies?.length > 0)
            ? `## Retrospective & Active Policies\n${JSON.stringify(prep.retrospective, null, 2)}\n`
            : "",
        "## Dimensions to Assess",
        JSON.stringify(batchObj.dimensions, null, 2),
        "",
        batchObj.concern_signals?.length > 0
            ? `## Synthesized Concern Signals\n${JSON.stringify(batchObj.concern_signals, null, 2)}\n`
            : "",
        "## Required JSON Output Format",
        "```json",
        JSON.stringify(schemaSubset, null, 2),
        "```",
    ]
        .filter(Boolean)
        .join("\n");
}

function spawnReviewRunnerProcess(rootDir, runner, runnerCmd, promptFilePath, promptText) {
    if (runnerCmd) {
        return spawn(runnerCmd, {
            cwd: rootDir,
            shell: true,
            env: {
                ...process.env,
                PLEXER_PROMPT_FILE: promptFilePath || "",
            },
            stdio: ["pipe", "pipe", "pipe"],
        });
    }
    const norm = (runner || "claude").toLowerCase();
    let bin = "claude";
    // Pipe prompt text via stdin instead of argv to avoid OS command-length limits
    // and keep large blind-review payloads out of process listings.
    let args = ["-p", "-"];
    if (norm === "codex") {
        bin = "codex";
        args = ["exec", "-"];
    } else if (norm === "gemini") {
        bin = "gemini";
        args = ["-p", ""];
    }
    return spawn(bin, args, {
        cwd: rootDir,
        stdio: ["pipe", "pipe", "pipe"],
    });
}

function tryKillChildProcess(child, signal) {
    try {
        child.kill(signal);
        return true;
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return false;
        throw err;
    }
}

function flushRunnerPromptStdin(child, runnerCmd, promptText) {
    if (!child.stdin) return;
    try {
        child.stdin.write(promptText || "");
        child.stdin.end();
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return;
        throw err;
    }
}

function invokeRunnerSubprocess(
    rootDir,
    runner,
    runnerCmd,
    promptFilePath,
    promptText,
    opts = {},
) {
    const stallKillSeconds = Number(opts.stallKillSeconds ?? 120);
    const stallMs = Math.max(50, stallKillSeconds * 1000);

    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawnReviewRunnerProcess(rootDir, runner, runnerCmd, promptFilePath, promptText);
        let stdout = "";
        let stderr = "";
        let settled = false;
        let stallTimer = null;
        let killEscalationTimer = null;

        const clearTimers = () => {
            if (stallTimer) {
                clearTimeout(stallTimer);
                stallTimer = null;
            }
            if (killEscalationTimer) {
                clearTimeout(killEscalationTimer);
                killEscalationTimer = null;
            }
        };

        const armStallWatchdog = () => {
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
                if (settled) return;
                settled = true;
                tryKillChildProcess(child, "SIGTERM");
                killEscalationTimer = setTimeout(() => {
                    tryKillChildProcess(child, "SIGKILL");
                }, 200);
                if (typeof killEscalationTimer.unref === "function") {
                    killEscalationTimer.unref();
                }
                rejectPromise(
                    new Error(`Runner stalled (silent for ${stallKillSeconds}s) and was killed`),
                );
            }, stallMs);
            if (typeof stallTimer.unref === "function") {
                stallTimer.unref();
            }
        };

        armStallWatchdog();

        child.stdout.on("data", (chunk) => {
            stdout += chunk.toString();
            armStallWatchdog();
        });
        child.stderr.on("data", (chunk) => {
            stderr += chunk.toString();
            armStallWatchdog();
        });
        child.on("error", (err) => {
            clearTimers();
            if (!settled) {
                settled = true;
                rejectPromise(err);
            }
        });
        child.on("close", (code) => {
            clearTimers();
            if (settled) return;
            settled = true;
            if (code !== 0) {
                rejectPromise(new Error(`Runner exited with code ${code}: ${stderr.trim()}`));
            } else {
                resolvePromise(stdout);
            }
        });

        flushRunnerPromptStdin(child, runnerCmd, promptText);
    });
}

async function executeSingleReviewBatchWithRetry(
    rootDir,
    hDir,
    prep,
    batchObj,
    runner,
    runnerCmd,
    maxRetries,
    retryBackoffMs,
    opts,
) {
    const promptMd = buildBatchPromptMarkdown(prep, batchObj);
    const promptPath = join(hDir, `batch-${batchObj.batch}.prompt.md`);
    const outPath = join(hDir, batchObj.output_file || `batch-${batchObj.batch}.raw.txt`);
    writeFileSync(promptPath, promptMd, "utf8");
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const rawOut = await invokeRunnerSubprocess(
                rootDir,
                runner,
                runnerCmd,
                promptPath,
                promptMd,
                opts,
            );
            writeFileSync(outPath, rawOut, "utf8");
            return {
                ok: true,
                result: {
                    batch: batchObj.batch,
                    persona: batchObj.persona?.name || null,
                    attempts: attempt + 1,
                    output_file: outPath,
                    status: "completed",
                },
            };
        } catch (err) {
            lastErr = err;
            if (attempt < maxRetries) {
                await new Promise((r) => setTimeout(r, retryBackoffMs * (attempt + 1)));
            }
        }
    }
    return {
        ok: false,
        error: {
            batch: batchObj.batch,
            error: lastErr?.message || "Batch failed",
        },
    };
}

/**
 * Run subjective review batches in bounded waves (`plexer health review --run-batches`),
 * write `batch-<N>.raw.txt`, merge, and import into `state`.
 */
export async function runReviewBatches(
    rootDir,
    contextDir,
    graph,
    state,
    config,
    zoneMap,
    readLines,
    totalProdFiles,
    opts = {},
) {
    const prep = prepareReview(contextDir, graph, state, zoneMap, readLines, opts);
    const hDir = healthDir(contextDir);
    mkdirSync(hDir, { recursive: true });

    const batches = prep.batches || [];
    const maxConcurrency =
        opts.parallel === false
            ? 1
            : Math.max(1, Math.min(5, Number(opts.concurrency) || 3));
    const runner = opts.runner || "claude";
    const runnerCmd = opts.runnerCmd || null;
    const maxRetries = Math.max(0, Number(opts.maxRetries ?? 1));
    const retryBackoffMs = Math.max(10, Number(opts.retryBackoffMs ?? 500));

    const batchResults = [];
    const batchErrors = [];

    for (let i = 0; i < batches.length; i += maxConcurrency) {
        const wave = batches.slice(i, i + maxConcurrency);
        const waveOutcomes = await Promise.all(
            wave.map((b) =>
                executeSingleReviewBatchWithRetry(
                    rootDir,
                    hDir,
                    prep,
                    b,
                    runner,
                    runnerCmd,
                    maxRetries,
                    retryBackoffMs,
                    opts,
                ),
            ),
        );
        for (const out of waveOutcomes) {
            if (out.ok) {
                batchResults.push(out.result);
            } else {
                batchErrors.push(out.error);
            }
        }
    }

    if (batchResults.length === 0) {
        return {
            action: "review_run_batches",
            status: "failed",
            runner: runnerCmd || runner,
            batches_attempted: batches.length,
            batches_completed: 0,
            errors: batchErrors,
        };
    }

    const completedFiles = batchResults.map((r) => r.output_file);
    const merged = mergeReviewBatches(completedFiles, { similarity: opts.similarity });
    merged.session = { id: prep.session_id, token: prep.token };
    const mergedPath = join(hDir, "merged_review.json");
    writeJsonAtomic(mergedPath, merged, true);

    const imp = importReview(state, config, merged, {
        contextDir,
        allowPartial: opts.allowPartial || batchErrors.length > 0,
        partialBatchFailure: batchErrors.length > 0,
        failedBatches: batchErrors.length,
        manualOverride: opts.manualOverride,
        attestedExternal: true,
        strictGuard: opts.strictGuard,
        attest: opts.attest || ATTEST_BLIND_REVIEW_EXAMPLE,
        totalProdFiles,
    });

    return {
        action: "review_run_batches",
        runner: runnerCmd || runner,
        concurrency: maxConcurrency,
        batches_attempted: batches.length,
        batches_completed: batchResults.length,
        batch_errors: batchErrors,
        merged_path: mergedPath,
        ...imp,
    };
}

function summarizeTopTriageDetectors(openIssues) {
    const byDet = new Map();
    for (const iss of openIssues) byDet.set(iss.detector, (byDet.get(iss.detector) || 0) + 1);
    return [...byDet.entries()].sort((a, b) => b[1] - a[1]).map(([d, c]) => `${d} (${c})`).join(", ");
}

function recordCompletedTriageStages(plan, state, openIssues, parsed, nowIso) {
    delete plan.triage.last_error;
    const topDets = summarizeTopTriageDetectors(openIssues);
    plan.triage.stages.observe = {
        report: parsed.observe || `Observed ${openIssues.length} open findings across: ${topDets || "none"}.`,
        updated_at: nowIso,
    };
    plan.triage.stages.reflect = {
        report: parsed.reflect || "Reviewed root causes and cross-module dependencies across open findings.",
        updated_at: nowIso,
    };
    plan.triage.stages.organize = {
        report: parsed.organize || "Prioritized high-tier architectural and boundary issues before local cleanup.",
        updated_at: nowIso,
    };
    plan.triage.completed = true;
    plan.triage.strategy = parsed.strategy || "Execute top-ranked clusters in order, verifying callers and tests after each batch.";
    plan.triage.completed_at = nowIso;
    if (state?.issues) {
        const allIssues = Object.values(state.issues);
        plan.triage.triaged_review_ids = allIssues
            .filter((i) => i.status === ISSUE_STATUS.OPEN && !i.suppressed && i.detector === "review")
            .map((i) => i.id);
        plan.triage.last_mechanical_count = allIssues.filter(
            (i) => i.status === ISSUE_STATUS.OPEN && !i.suppressed && i.detector !== "review",
        ).length;
    }
}

/**
 * Automate living plan triage stages (`observe`, `reflect`, `organize`, `complete`)
 * via the configured CLI runner (`plexer health plan triage --run-stages`).
 */
export async function runTriageStages(rootDir, contextDir, state, plan, opts = {}) {
    const runner = opts.runner || "claude";
    const runnerCmd = opts.runnerCmd || null;
    const hDir = healthDir(contextDir);
    mkdirSync(hDir, { recursive: true });

    const openIssues = Object.values(state.issues || {})
        .filter((i) => i.status === ISSUE_STATUS.OPEN && !i.suppressed)
        .slice(0, 40)
        .map((i) => ({ id: i.id, detector: i.detector, tier: i.tier, file: i.file, summary: i.summary }));

    const promptText = [
        "# Codebase Health Triage",
        "Analyze the open findings below and return a JSON object with keys:",
        '`{ "observe": "...", "reflect": "...", "organize": "...", "strategy": "..." }`',
        "",
        JSON.stringify(openIssues, null, 2),
    ].join("\n");
    const promptPath = join(hDir, "triage.prompt.md");
    writeFileSync(promptPath, promptText, "utf8");

    let parsed = null;
    let runnerError = null;
    try {
        const rawOut = await invokeRunnerSubprocess(rootDir, runner, runnerCmd, promptPath, promptText, opts);
        parsed = parseReviewRawText(rawOut);
    } catch (err) {
        runnerError = err?.message || String(err || "Triage runner failed");
    }

    const nowIso = new Date().toISOString();
    if (!plan.triage) plan.triage = emptyLivingPlan().triage;
    if (!plan.triage.stages) plan.triage.stages = {};

    if (runnerError || !parsed) {
        plan.triage.last_error = { message: runnerError || "Triage runner returned empty output", runner: runnerCmd || runner, at: nowIso };
        return {
            ok: false, action: "plan_triage_run_stages", status: "error",
            error: plan.triage.last_error.message, runner: runnerCmd || runner, stage: "error",
            triage: plan.triage, stale: state ? isTriageStale(plan, state) : false,
        };
    }

    recordCompletedTriageStages(plan, state, openIssues, parsed, nowIso);
    return { action: "plan_triage_run_stages", runner: runnerCmd || runner, stage: "complete", triage: plan.triage, stale: false };
}
