#!/usr/bin/env node
/**
 * Automated prompt-leakage & holdout-integrity linter (`bench/audit-leakage.js`).
 *
 * Usage:
 *   node bench/audit-leakage.js [--suite v2|v3|stress|realistic|edge|peak|drift|pillars|v1|all] [--strict-v1] [--json]
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { V3_TASKS } from "./v3/tasks.js";
import { STRESS_TASKS } from "./v3/stress-tasks.js";
import { REALISTIC_TASKS, verifyRealisticHoldoutLockFile } from "./v3/realistic-tasks.js";
import { EDGE_TASKS, verifyEdgeHoldoutLockFile } from "./v3/edge-tasks.js";
import { FLOW_TASKS } from "./v3/flow-tasks.js";
import { PEAK_TASKS, verifyPeakHoldoutLockFile } from "./v3/peak-tasks.js";
import { ALL_DRIFT_TASKS, FORBIDDEN_DRIFT_LEAK_RE, verifyDriftHoldoutLockFile } from "./drift-tasks.js";
import { ALL_DRIFT_HARD_TASKS, verifyDriftHardHoldoutLockFile } from "./drift-hard-tasks.js";
import { PILLARS_TASKS, verifyPillarsHoldoutLockFile } from "./pillars-tasks.js";

/**
 * Known anti-gaming patterns that MUST NEVER appear inside production code, rules,
 * skills, hooks, or plugin manifests: benchmark prompt translations, rubric cues,
 * or benchmark task/seed identifiers.
 */
const FORBIDDEN_SRC_PATTERNS = [
    { kind: "bench_prompt_translation", re: /0\[\\s-\]byte|zero_size/i, reason: "Hardcoded benchmark 0-byte -> zero_size prompt translation in production code" },
    { kind: "bench_rubric_cue", re: /Answer\\s\+concisely\\s\+with\\s\+exact|Answer concisely with exact/i, reason: "Hardcoded benchmark rubric prompt phrase in production code" },
    { kind: "bench_task_word_hack", re: /\\balongside\\b|insert\|remove\|move/i, reason: "Hardcoded benchmark task-specific token filter in production code" },
    { kind: "bench_v3_leak", re: /\b(?:v3-proc-|v3-obf-|plexer-v3-seed|obf_seed_2026)\b/i, reason: "v3 benchmark seed or task identifier referenced inside production files" },
];

/**
 * Benchmark temp-path sniffing patterns forbidden in `src/` and `bin/`
 * (benchmark arms must use explicit env flags like `PLEXER_DISABLED=1` / `PLEXER_DISABLE_HOOKS=1`).
 */
const FORBIDDEN_BENCH_PATH_PATTERNS = [
    {
        kind: "bench_path_sniffing",
        re: /(?:\\\/|\/)(?:var(?:\\\/|\/))?tmp(?:\\\/|\/)plexer-(?!%lu\/%s\.sock\b|\$\{[^}]+\}\/)/i,
        reason: "Hardcoded benchmark temp path (/tmp/plexer- or /var/tmp/plexer-) referenced in src/ or bin/",
    },
    {
        kind: "bench_path_sniffing",
        re: /\b(?:plexer_swebench|plexer_ab)\b/i,
        reason: "Hardcoded benchmark directory token (plexer_swebench / plexer_ab) referenced in src/ or bin/",
    },
    {
        kind: "bench_path_sniffing",
        re: /(?:\\\/|\/)plexer-(?:ab|bench|swebench|large|v3|drift)-/i,
        reason: "Hardcoded benchmark worktree path prefix (/plexer-{ab,bench,swebench,large,v3,drift}-) referenced in src/ or bin/",
    },
];

const REPO_AUDIT_DIRS = ["src", "bin", "rules", "skills", "sidecars"];
const REPO_AUDIT_ROOT_FILES = ["SKILL.md", "hooks.json", "plugin.json"];
const AUDIT_TEXT_EXT_RE = /\.(?:js|mjs|cjs|ts|sh|md|json|html|css|py|luau|c|scm|yaml|yml)$/i;

function walkAuditFiles(dir, out = []) {
    if (!existsSync(dir)) return out;
    for (const ent of readdirSync(dir)) {
        if (ent === "node_modules" || ent.startsWith(".")) continue;
        const full = join(dir, ent);
        const st = statSync(full, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isDirectory()) walkAuditFiles(full, out);
        else if (AUDIT_TEXT_EXT_RE.test(ent)) out.push(full);
    }
    return out;
}

/**
 * Auto-derive forbidden benchmark tokens from all v3 & stress tasks:
 * - all corpus repo names
 * - all obfuscated/procedural target symbol names (`length >= 8`)
 * - all benchmark task IDs
 */
export function deriveBenchmarkForbiddenTokens(tasks = [...V3_TASKS, ...STRESS_TASKS, ...REALISTIC_TASKS, ...EDGE_TASKS, ...FLOW_TASKS, ...PEAK_TASKS, ...ALL_DRIFT_TASKS, ...ALL_DRIFT_HARD_TASKS, ...PILLARS_TASKS]) {
    const repos = new Set();
    const symbols = new Set();
    const taskIds = new Set();
    for (const t of tasks) {
        if (typeof t?.repo === "string" && t.repo.trim().length >= 4) {
            repos.add(t.repo.trim());
        }
        if (typeof t?.id === "string" && t.id.trim().length >= 2) {
            taskIds.add(t.id.trim());
        }
        for (const sym of t?.goldSymbols || []) {
            if (typeof sym === "string" && sym.trim().length >= 8) {
                symbols.add(sym.trim());
            }
        }
    }
    return {
        repos: [...repos].sort(),
        symbols: [...symbols].sort(),
        taskIds: [...taskIds].sort(),
    };
}

/**
 * Scan production repo surfaces (`src/`, `bin/`, `rules/`, `skills/`, `sidecars/`,
 * `SKILL.md`, `hooks.json`, `plugin.json`) for benchmark-fitted hacks, temp-path sniffing,
 * or benchmark corpus/symbol/task leakage.
 */
export function auditSourceAntiGaming(repoRoot = resolve(import.meta.dirname, ".."), extraForbiddenTokens = []) {
    const files = [];
    for (const relDir of REPO_AUDIT_DIRS) {
        walkAuditFiles(join(repoRoot, relDir), files);
    }
    for (const relFile of REPO_AUDIT_ROOT_FILES) {
        const full = join(repoRoot, relFile);
        if (existsSync(full) && statSync(full, { throwIfNoEntry: false })?.isFile()) {
            files.push(full);
        }
    }
    files.sort();

    const derived = deriveBenchmarkForbiddenTokens();
    const violations = [];
    const seenTokens = new Set();
    const dynamicRules = [];

    const addTokenRule = (tok, kind, label) => {
        if (typeof tok !== "string" || tok.length < 6 || seenTokens.has(tok)) return;
        seenTokens.add(tok);
        dynamicRules.push({
            kind,
            re: new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(tok)}(?![A-Za-z0-9_])`),
            reason: `${label} "${tok}" found in production surface`,
        });
    };

    for (const repo of derived.repos) addTokenRule(repo, "bench_corpus_repo", "Benchmark corpus repo");
    for (const sym of derived.symbols) addTokenRule(sym, "bench_target_symbol", "Benchmark target symbol");
    for (const tok of extraForbiddenTokens) addTokenRule(tok, "bench_seed_token", "Benchmark-only identifier");

    const shortTaskIds = derived.taskIds.filter((id) => id.length < 6);
    const longTaskIds = derived.taskIds.filter((id) => id.length >= 6);
    for (const id of longTaskIds) addTokenRule(id, "bench_task_id", "Benchmark task ID");
    if (shortTaskIds.length > 0) {
        const alt = shortTaskIds.map(escapeRegExp).join("|");
        dynamicRules.push({
            kind: "bench_task_id",
            re: new RegExp(`(?:\\b(?:v3|stress|task|bench)[_:/-](?:${alt})\\b|['"\`](?:${alt})['"\`])`),
            reason: "Hardcoded v3/stress benchmark task ID found in production surface",
        });
    }

    const baseRules = [...FORBIDDEN_SRC_PATTERNS, ...dynamicRules];
    for (const file of files) {
        const text = readFileSync(file, "utf8");
        const rel = relative(repoRoot, file).replace(/\\/g, "/");
        const isSrcOrBin = rel.startsWith("src/") || rel.startsWith("bin/");
        const rules = isSrcOrBin ? [...baseRules, ...FORBIDDEN_BENCH_PATH_PATTERNS] : baseRules;
        for (const rule of rules) {
            if (rule.re.test(text)) {
                violations.push({ id: rel, kind: rule.kind, token: rel, reason: `${rel}: ${rule.reason}` });
            }
        }
    }
    return {
        passed: violations.length === 0,
        filesScanned: files.length,
        derivedCounts: {
            repos: derived.repos.length,
            symbols: derived.symbols.length,
            taskIds: derived.taskIds.length,
        },
        violations,
    };
}

/**
 * Compute deterministic SHA-256 over a task's placeholder prompt (`prompt("<REPO>")`).
 */
export function computePromptSha256(task) {
    const text = typeof task.prompt === "function" ? task.prompt("<REPO>") : String(task.prompt || "");
    return createHash("sha256").update(text, "utf8").digest("hex");
}

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWholeToken(text, tok) {
    if (!tok) return false;
    const esc = escapeRegExp(tok);
    const re = new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`);
    return re.test(text);
}

/**
 * Audit a single benchmark task for file-path hints and internal symbol leakage.
 */
export function auditTaskLeakage(task) {
    const basePrompt =
        typeof task.prompt === "function" ? task.prompt("<REPO>") : String(task.prompt || "");
    const turnsText = Array.isArray(task.turns) ? task.turns.join("\n") : "";
    const promptText = [basePrompt, turnsText].filter(Boolean).join("\n");
    const allowTerms = new Set(task.allowPublicApiTerms || []);
    const violations = [];

    const isIntentionalSpecControl =
        Boolean(task.intentionalSpecControl) ||
        (Boolean(task.negativeControl) &&
            (task.category === "local-typo" || task.category === "non-indexed-config"));
    const isCodeEditTask =
        task.category === "code-edit" || task.kind === "code_edit" || task.kind === "multiturn";
    const isExplicitFeatureSpec =
        task.promptStyle === "edit" ||
        /^\s*(?:Add|Extend|Implement|Update|Rename|Inspect)\b/i.test(promptText);
    const hasSymptomPhrasing =
        task.promptStyle === "symptom" ||
        Boolean(task.deLeaked) ||
        (!isExplicitFeatureSpec &&
            /\b(?:failing assertions?|diagnose|root cause|regression|two defects|underlying (?:production )?bug)\b/i.test(
                promptText
            ));
    const isSymptomOrDiscovery = !isCodeEditTask || hasSymptomPhrasing;

    // 1. Check file path / filename-with-ext leakage (including coupledFiles for drift tasks)
    if (!isIntentionalSpecControl) {
        const goldFiles = [...new Set([...(task.goldFiles || task.gold_files || []), ...(task.coupledFiles || [])])];
        for (const rel of goldFiles) {
            if (!rel) continue;
            if (promptText.includes(rel)) {
                violations.push({
                    kind: "file_path",
                    token: rel,
                    reason: `Prompt mentions target file path "${rel}"`,
                });
                continue;
            }
            const base = basename(rel);
            if (base.includes(".") && containsWholeToken(promptText, base)) {
                violations.push({
                    kind: "file_basename",
                    token: base,
                    reason: `Prompt mentions target file basename "${base}"`,
                });
                continue;
            }
            const parts = rel.split("/").filter(Boolean);
            if (parts.length >= 2) {
                const dirHint = `${parts.slice(0, -1).join("/")}/`;
                if (promptText.includes(dirHint)) {
                    violations.push({
                        kind: "dir_hint",
                        token: dirHint,
                        reason: `Prompt mentions target directory "${dirHint}"`,
                    });
                }
            }
        }
    }

    // 1b. Drift tasks must never leak hidden coupled artifact categories (CI/manifest/HTML/SQL/etc.)
    if (!isIntentionalSpecControl && !task.negativeControl && Array.isArray(task.coupledFiles) && task.coupledFiles.length > 0) {
        const leakMatch = FORBIDDEN_DRIFT_LEAK_RE.exec(promptText);
        if (leakMatch) {
            violations.push({
                kind: "drift_artifact_leak",
                token: leakMatch[0],
                reason: `Drift prompt leaks hidden coupled artifact term "${leakMatch[0]}"`,
            });
        }
    }

    // 2. Check internal/gold symbol leakage (including symptom-phrased code-edit tasks)
    if (isSymptomOrDiscovery && !isIntentionalSpecControl) {
        const goldSyms = task.goldSymbols || task.oracleTokens || [];
        const leakedSyms = [];
        for (const sym of goldSyms) {
            if (!sym || allowTerms.has(sym)) continue;
            if (containsWholeToken(promptText, sym)) {
                leakedSyms.push(sym);
                const isPrivateOrDotted = sym.startsWith("_") || /\.[A-Za-z_]/.test(sym);
                if (isPrivateOrDotted) {
                    violations.push({
                        kind: "internal_symbol",
                        token: sym,
                        reason: `Prompt leaks internal/private symbol "${sym}"`,
                    });
                }
            }
        }
        if (leakedSyms.length > 1) {
            violations.push({
                kind: "multi_symbol_leak",
                token: leakedSyms.join(", "),
                reason: `Discovery/symptom prompt contains ${leakedSyms.length} gold symbols verbatim (>1): ${leakedSyms.join(", ")}`,
            });
        }
    }

    return {
        id: task.id,
        passed: violations.length === 0,
        symptomChecked: Boolean(isSymptomOrDiscovery && !isIntentionalSpecControl),
        violations,
    };
}

/**
 * Audit a suite of tasks, compute train/holdout repo overlap, and validate locked holdout manifests.
 */
export function auditSuiteLeakage(tasks, opts = {}) {
    const taskResults = tasks.map((t) => auditTaskLeakage(t));
    const manifestViolations = [];

    const isHoldoutTask = (t) => Boolean(t.holdout || t.split === "holdout");
    const nonNegTrain = tasks.filter((t) => !isHoldoutTask(t) && !t.negativeControl);
    const nonNegHoldout = tasks.filter((t) => isHoldoutTask(t) && !t.negativeControl);
    const trainRepos = [...new Set(nonNegTrain.map((t) => t.repo).filter(Boolean))].sort();
    const holdoutRepos = [...new Set(nonNegHoldout.map((t) => t.repo).filter(Boolean))].sort();
    const trainRepoSet = new Set(trainRepos);
    const overlappingRepos = holdoutRepos.filter((r) => trainRepoSet.has(r));

    const allowSharedGroups = new Set(opts.allowSharedGroups || []);
    let disallowedOverlapRepos = [...overlappingRepos];
    if (allowSharedGroups.size > 0) {
        const strictTrainRepos = new Set(
            nonNegTrain
                .filter((t) => !allowSharedGroups.has(t.group))
                .map((t) => t.repo)
                .filter(Boolean)
        );
        const strictHoldoutRepos = [
            ...new Set(
                nonNegHoldout
                    .filter((t) => !allowSharedGroups.has(t.group))
                    .map((t) => t.repo)
                    .filter(Boolean)
            ),
        ].sort();
        disallowedOverlapRepos = strictHoldoutRepos.filter((r) => strictTrainRepos.has(r));
    }

    const shouldEnforceOverlap =
        Boolean(opts.holdoutManifest) || Boolean(opts.strictRepoOverlap) || Boolean(opts.checkRepoOverlap);
    if (shouldEnforceOverlap) {
        const toFlag = allowSharedGroups.size > 0 ? disallowedOverlapRepos : overlappingRepos;
        for (const hr of toFlag) {
            manifestViolations.push({
                id: "HOLDOUT",
                kind: "repo_overlap",
                token: hr,
                reason: `Holdout repo "${hr}" also appears in train tasks`,
            });
        }
    }

    if (opts.holdoutManifest) {
        const manifest = opts.holdoutManifest;
        const byId = new Map(tasks.map((t) => [t.id, t]));
        for (const hid of manifest.v2HoldoutTaskIds || []) {
            const task = byId.get(hid);
            if (!task) {
                manifestViolations.push({
                    id: hid,
                    kind: "missing_holdout_task",
                    token: hid,
                    reason: `Holdout manifest lists missing task "${hid}"`,
                });
                continue;
            }
            if (!isHoldoutTask(task)) {
                manifestViolations.push({
                    id: hid,
                    kind: "holdout_flag_mismatch",
                    token: hid,
                    reason: `Holdout task "${hid}" must have holdout: true`,
                });
            }
            const expectedSha = manifest.promptSha256?.[hid];
            if (expectedSha) {
                const actualSha = computePromptSha256(task);
                if (actualSha !== expectedSha) {
                    manifestViolations.push({
                        id: hid,
                        kind: "prompt_sha_mismatch",
                        token: actualSha,
                        reason: `Holdout prompt SHA mismatch for ${hid} (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
                    });
                }
            }
        }
    }

    const totalUniqueRepos = new Set([...trainRepos, ...holdoutRepos]).size;
    const repoOverlap = {
        trainRepos,
        holdoutRepos,
        overlappingRepos,
        disallowedOverlapRepos,
        overlapCount: overlappingRepos.length,
        disallowedCount: disallowedOverlapRepos.length,
        totalUniqueRepos,
        overlapRatio: totalUniqueRepos > 0 ? Number((overlappingRepos.length / totalUniqueRepos).toFixed(3)) : 0,
    };

    const totalViolations =
        taskResults.reduce((a, r) => a + r.violations.length, 0) + manifestViolations.length;
    return {
        passed: totalViolations === 0,
        totalTasks: tasks.length,
        cleanTasks: taskResults.filter((r) => r.passed).length,
        totalViolations,
        repoOverlap,
        taskResults,
        manifestViolations,
    };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const args = process.argv.slice(2);
    const suiteIdx = args.indexOf("--suite");
    const suiteArg = suiteIdx >= 0 && args[suiteIdx + 1] ? args[suiteIdx + 1] : "v2";
    const strictV1 = args.includes("--strict-v1");
    const asJson = args.includes("--json");

    const { ALL_V2_TASKS } = await import("./v2-tasks.js");
    const holdoutPath = resolve(import.meta.dirname, "v2-holdout.json");
    const holdoutManifest = existsSync(holdoutPath)
        ? JSON.parse(readFileSync(holdoutPath, "utf8"))
        : null;

    const srcAudit = auditSourceAntiGaming(resolve(import.meta.dirname, ".."));
    const v2Audit = auditSuiteLeakage(ALL_V2_TASKS, { holdoutManifest });
    let v3Audit = null;
    const v3TasksPath = resolve(import.meta.dirname, "v3", "tasks.js");
    if (existsSync(v3TasksPath) && (suiteArg === "v3" || suiteArg === "all")) {
        const { ALL_V3_TASKS, verifyHoldoutLockFile } = await import("./v3/tasks.js");
        v3Audit = auditSuiteLeakage(ALL_V3_TASKS, {
            checkRepoOverlap: true,
            allowSharedGroups: ["procedural", "multiturn"],
        });
        const lockRes = verifyHoldoutLockFile();
        if (!lockRes.ok) {
            v3Audit.manifestViolations.push({
                id: "V3_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(lockRes.error || JSON.stringify(lockRes.mismatches)),
                reason: `v3 holdout.json lock mismatch: ${lockRes.error || JSON.stringify(lockRes.mismatches)}`,
            });
            v3Audit.totalViolations += 1;
            v3Audit.passed = false;
        }
    }
    let stressAudit = null;
    const stressTasksPath = resolve(import.meta.dirname, "v3", "stress-tasks.js");
    if (existsSync(stressTasksPath) && (suiteArg === "v3" || suiteArg === "stress" || suiteArg === "all")) {
        const { STRESS_TASKS, verifyStressHoldoutLockFile } = await import("./v3/stress-tasks.js");
        stressAudit = auditSuiteLeakage(STRESS_TASKS, {
            checkRepoOverlap: true,
            strictRepoOverlap: true,
        });
        const sLock = verifyStressHoldoutLockFile();
        if (!sLock.ok) {
            stressAudit.manifestViolations.push({
                id: "V3_STRESS_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(sLock.error || JSON.stringify(sLock.mismatches)),
                reason: `v3 stress-holdout.json lock mismatch: ${sLock.error || JSON.stringify(sLock.mismatches)}`,
            });
            stressAudit.totalViolations += 1;
            stressAudit.passed = false;
        }
    }
    let realisticAudit = null;
    if (suiteArg === "v3" || suiteArg === "realistic" || suiteArg === "all") {
        realisticAudit = auditSuiteLeakage(REALISTIC_TASKS, {
            checkRepoOverlap: true,
            strictRepoOverlap: true,
        });
        const rLock = verifyRealisticHoldoutLockFile();
        if (!rLock.ok) {
            realisticAudit.manifestViolations.push({
                id: "V3_REALISTIC_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(rLock.error || JSON.stringify(rLock.mismatches)),
                reason: `v3 realistic-holdout.lock.json mismatch: ${rLock.error || JSON.stringify(rLock.mismatches)}`,
            });
            realisticAudit.totalViolations += 1;
            realisticAudit.passed = false;
        }
    }
    let edgeAudit = null;
    if (suiteArg === "v3" || suiteArg === "edge" || suiteArg === "all") {
        edgeAudit = auditSuiteLeakage(EDGE_TASKS, {
            checkRepoOverlap: true,
            strictRepoOverlap: true,
        });
        const eLock = verifyEdgeHoldoutLockFile();
        if (!eLock.ok) {
            edgeAudit.manifestViolations.push({
                id: "V3_EDGE_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(eLock.error || JSON.stringify(eLock.mismatches)),
                reason: `v3 edge-holdout.lock.json mismatch: ${eLock.error || JSON.stringify(eLock.mismatches)}`,
            });
            edgeAudit.totalViolations += 1;
            edgeAudit.passed = false;
        }
    }
    let peakAudit = null;
    if (suiteArg === "v3" || suiteArg === "peak" || suiteArg === "all") {
        peakAudit = auditSuiteLeakage(PEAK_TASKS, {
            checkRepoOverlap: true,
            strictRepoOverlap: true,
        });
        const pLock = verifyPeakHoldoutLockFile();
        if (!pLock.ok) {
            peakAudit.manifestViolations.push({
                id: "V3_PEAK_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(pLock.error || JSON.stringify(pLock.mismatches)),
                reason: `v3 peak-holdout.lock.json mismatch: ${pLock.error || JSON.stringify(pLock.mismatches)}`,
            });
            peakAudit.totalViolations += 1;
            peakAudit.passed = false;
        }
    }
    let driftAudit = null;
    if (suiteArg === "drift" || suiteArg === "all") {
        driftAudit = auditSuiteLeakage([...ALL_DRIFT_TASKS, ...ALL_DRIFT_HARD_TASKS], {
            checkRepoOverlap: true,
            strictRepoOverlap: true,
        });
        const driftLock = verifyDriftHoldoutLockFile();
        if (!driftLock.ok) {
            driftAudit.manifestViolations.push({
                id: "DRIFT_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(driftLock.error || JSON.stringify(driftLock.mismatches)),
                reason: `drift-holdout.lock.json mismatch: ${driftLock.error || JSON.stringify(driftLock.mismatches)}`,
            });
            driftAudit.totalViolations += 1;
            driftAudit.passed = false;
        }
        const hardLock = verifyDriftHardHoldoutLockFile();
        if (!hardLock.ok) {
            driftAudit.manifestViolations.push({
                id: "DRIFT_HARD_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(hardLock.error || JSON.stringify(hardLock.mismatches)),
                reason: `drift-hard-holdout.lock.json mismatch: ${hardLock.error || JSON.stringify(hardLock.mismatches)}`,
            });
            driftAudit.totalViolations += 1;
            driftAudit.passed = false;
        }
        for (const reqFile of ["drift-tasks.js", "drift-hard-tasks.js", "drift-eval.js", "drift-ab.js", "drift-holdout.lock.json", "drift-hard-holdout.lock.json"]) {
            if (!existsSync(resolve(import.meta.dirname, reqFile))) {
                driftAudit.manifestViolations.push({
                    id: "DRIFT_SUITE_FILES",
                    kind: "missing_suite_file",
                    token: reqFile,
                    reason: `Required drift suite file missing: bench/${reqFile}`,
                });
                driftAudit.totalViolations += 1;
                driftAudit.passed = false;
            }
        }
    }
    let pillarsAudit = null;
    if (suiteArg === "pillars" || suiteArg === "all") {
        pillarsAudit = auditSuiteLeakage(PILLARS_TASKS, {
            checkRepoOverlap: true,
            strictRepoOverlap: true,
        });
        const pillarsLock = verifyPillarsHoldoutLockFile();
        if (!pillarsLock.ok) {
            pillarsAudit.manifestViolations.push({
                id: "PILLARS_HOLDOUT_LOCK",
                kind: "holdout_sha_mismatch",
                token: String(pillarsLock.error || JSON.stringify(pillarsLock.mismatches)),
                reason: `pillars-holdout.lock.json mismatch: ${pillarsLock.error || JSON.stringify(pillarsLock.mismatches)}`,
            });
            pillarsAudit.totalViolations += 1;
            pillarsAudit.passed = false;
        }
        const existingSuiteRepos = new Set(
            [...V3_TASKS, ...STRESS_TASKS, ...REALISTIC_TASKS, ...EDGE_TASKS, ...FLOW_TASKS, ...PEAK_TASKS, ...ALL_DRIFT_TASKS, ...ALL_DRIFT_HARD_TASKS]
                .map((t) => t?.repo)
                .filter(Boolean)
        );
        for (const pt of PILLARS_TASKS) {
            if (pt.repo && existingSuiteRepos.has(pt.repo)) {
                pillarsAudit.manifestViolations.push({
                    id: pt.id,
                    kind: "cross_suite_repo_overlap",
                    token: pt.repo,
                    reason: `Pillars repo "${pt.repo}" overlaps with an existing benchmark suite`,
                });
                pillarsAudit.totalViolations += 1;
                pillarsAudit.passed = false;
            }
        }
        for (const reqFile of ["pillars-tasks.js", "pillars-eval.js", "pillars-ab.js", "pillars-holdout.lock.json"]) {
            if (!existsSync(resolve(import.meta.dirname, reqFile))) {
                pillarsAudit.manifestViolations.push({
                    id: "PILLARS_SUITE_FILES",
                    kind: "missing_suite_file",
                    token: reqFile,
                    reason: `Required pillars suite file missing: bench/${reqFile}`,
                });
                pillarsAudit.totalViolations += 1;
                pillarsAudit.passed = false;
            }
        }
    }
    let v1Audit = null;
    if (suiteArg === "v1" || suiteArg === "all") {
        const { TASKS } = await import("./archive/tasks.js");
        const { LARGE_TASKS } = await import("./large-tasks.js");
        v1Audit = auditSuiteLeakage([...TASKS, ...LARGE_TASKS], {});
    }

    const gatePassed =
        srcAudit.passed &&
        (suiteArg === "v3" || suiteArg === "stress" || suiteArg === "realistic" || suiteArg === "edge" || suiteArg === "peak" || suiteArg === "drift" || suiteArg === "pillars"
            ? (!v3Audit || v3Audit.passed) && (!driftAudit || driftAudit.passed) && (!pillarsAudit || pillarsAudit.passed)
            : suiteArg === "v1"
              ? true
              : v2Audit.passed) &&
        (!v3Audit || v3Audit.passed) &&
        (!stressAudit || stressAudit.passed) &&
        (!realisticAudit || realisticAudit.passed) &&
        (!edgeAudit || edgeAudit.passed) &&
        (!peakAudit || peakAudit.passed) &&
        (!driftAudit || driftAudit.passed) &&
        (!pillarsAudit || pillarsAudit.passed) &&
        (!strictV1 || !v1Audit || v1Audit.passed);

    if (asJson) {
        console.log(JSON.stringify({ gatePassed, srcAudit, v3: v3Audit, stress: stressAudit, realistic: realisticAudit, edge: edgeAudit, peak: peakAudit, drift: driftAudit, pillars: pillarsAudit, v2: v2Audit, v1: v1Audit }, null, 2));
    } else {
        console.log(`=== Benchmark Leakage & Anti-Gaming Audit (suite=${suiteArg}) ===`);
        console.log(
            `repo-wide anti-gaming: ${srcAudit.passed ? "PASS" : "FAIL"} ` +
                `(${srcAudit.filesScanned} files scanned; derived ${srcAudit.derivedCounts.repos} repos, ` +
                `${srcAudit.derivedCounts.symbols} symbols, ${srcAudit.derivedCounts.taskIds} task IDs; ` +
                `${srcAudit.violations.length} violations)`
        );
        for (const v of srcAudit.violations) console.log(`  [FAIL] ${v.reason}`);
        if (pillarsAudit) {
            const ov = pillarsAudit.repoOverlap;
            console.log(
                `pillars suite: ${pillarsAudit.passed ? "PASS" : "FAIL"} ` +
                    `(${pillarsAudit.cleanTasks}/${pillarsAudit.totalTasks} clean, ${pillarsAudit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos})`
            );
            for (const r of pillarsAudit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
            }
            for (const mv of pillarsAudit.manifestViolations) console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
        }
        if (driftAudit) {
            const ov = driftAudit.repoOverlap;
            console.log(
                `drift suite: ${driftAudit.passed ? "PASS" : "FAIL"} ` +
                    `(${driftAudit.cleanTasks}/${driftAudit.totalTasks} clean, ${driftAudit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos})`
            );
            for (const r of driftAudit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
            }
            for (const mv of driftAudit.manifestViolations) console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
        }
        if (stressAudit) {
            const ov = stressAudit.repoOverlap;
            console.log(
                `v3 stress suite: ${stressAudit.passed ? "PASS" : "FAIL"} ` +
                    `(${stressAudit.cleanTasks}/${stressAudit.totalTasks} clean, ${stressAudit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos})`
            );
            for (const r of stressAudit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
            }
            for (const mv of stressAudit.manifestViolations) console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
        }
        if (realisticAudit) {
            const ov = realisticAudit.repoOverlap;
            console.log(
                `v3 realistic suite: ${realisticAudit.passed ? "PASS" : "FAIL"} ` +
                    `(${realisticAudit.cleanTasks}/${realisticAudit.totalTasks} clean, ${realisticAudit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos})`
            );
            for (const r of realisticAudit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
            }
            for (const mv of realisticAudit.manifestViolations) console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
        }
        if (edgeAudit) {
            const ov = edgeAudit.repoOverlap;
            console.log(
                `v3 edge suite: ${edgeAudit.passed ? "PASS" : "FAIL"} ` +
                    `(${edgeAudit.cleanTasks}/${edgeAudit.totalTasks} clean, ${edgeAudit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos})`
            );
            for (const r of edgeAudit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
            }
            for (const mv of edgeAudit.manifestViolations) console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
        }
        if (peakAudit) {
            const ov = peakAudit.repoOverlap;
            console.log(
                `v3 peak suite: ${peakAudit.passed ? "PASS" : "FAIL"} ` +
                    `(${peakAudit.cleanTasks}/${peakAudit.totalTasks} clean, ${peakAudit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos})`
            );
            for (const r of peakAudit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
            }
            for (const mv of peakAudit.manifestViolations) console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
        }
        if (v3Audit) {
            const ov = v3Audit.repoOverlap;
            const sharedNote = ov.overlappingRepos.length
                ? ` [shared procedural: ${ov.overlappingRepos.join(", ")}; disallowed: ${ov.disallowedCount}]`
                : "";
            console.log(
                `v3 suite: ${v3Audit.passed ? "PASS" : "FAIL"} ` +
                    `(${v3Audit.cleanTasks}/${v3Audit.totalTasks} clean, ${v3Audit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos}${sharedNote})`
            );
            for (const r of v3Audit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
            }
            for (const mv of v3Audit.manifestViolations) console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
        }
        if (suiteArg !== "v1" && suiteArg !== "v3" && suiteArg !== "stress" && suiteArg !== "realistic" && suiteArg !== "edge" && suiteArg !== "peak" && suiteArg !== "drift" && suiteArg !== "pillars") {
            const ov = v2Audit.repoOverlap;
            console.log(
                `v2 suite: ${v2Audit.passed ? "PASS" : "FAIL"} ` +
                    `(${v2Audit.cleanTasks}/${v2Audit.totalTasks} clean, ${v2Audit.totalViolations} violations, ` +
                    `repo_overlap=${ov.overlapCount}/${ov.totalUniqueRepos})`
            );
            for (const r of v2Audit.taskResults.filter((x) => !x.passed)) {
                for (const v of r.violations) {
                    console.log(`  [FAIL] ${r.id} (${v.kind}): ${v.reason}`);
                }
            }
            for (const mv of v2Audit.manifestViolations) {
                console.log(`  [FAIL] ${mv.id} (${mv.kind}): ${mv.reason}`);
            }
        }
        if (v1Audit) {
            console.log(
                `v1 archive diagnostic: ${v1Audit.cleanTasks}/${v1Audit.totalTasks} clean, ${v1Audit.totalViolations} historical leaks`
            );
            for (const r of v1Audit.taskResults.filter((x) => !x.passed)) {
                console.log(
                    `  [v1-hist] ${r.id}: ${r.violations.map((v) => `${v.kind}:${v.token}`).join(" | ")}`
                );
            }
        }
    }

    if (!gatePassed) process.exit(1);
}
