/**
 * SQLite health snapshot persistence, zone classification, and git-tracked waiver engine (`src/health/store.js`).
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    getHealthFindings,
    getLatestHealthRun,
    getSqliteMeta,
    insertHealthFindingsBatch,
    insertHealthRun,
    openSqliteStore,
    prepareStmt,
    setSqliteMeta,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { tryRealpath } from "../util/fs.js";
import { git } from "../util/git.js";
import { globToRegExp, isDependencyPath, isGeneratedPath, isTestPath, toPosixPath } from "../util/paths.js";
import { resolveSafeRepoFile } from "../util/spans.js";

const REVIEW_META_KEY = "health_review_v2_json";
const HEALTH_AST_CACHE_META_KEY = "health_ast_cache_v1_json";
export const HEALTH_AST_CACHE_VERSION = "health-cache-v13";
const HEALTH_FILE_CACHE_VERSION = 1;
const HEALTH_FILE_CACHE_DDL =
    "CREATE TABLE IF NOT EXISTS health_file_cache (path TEXT PRIMARY KEY, hash TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL)";
const ensuredHealthFileCacheDbs = new WeakSet();

export const SEVERITY_ORDER = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1, info: 0 });
const RISK_SEVERITY_WEIGHT = Object.freeze({ critical: 6.0, high: 3.0, medium: 1.2, low: 0.4, info: 0.1 });
export const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);
const VALID_DIMENSIONS = new Set(["architecture", "dead_code", "duplication", "slop_correctness", "integrity_tests"]);
const RULES_BY_DIMENSION = {
    architecture: ["dep_cycle", "layer_violation", "sdp_violation", "low_cohesion", "hidden_coupling"],
    dead_code: [
        "dead_module",
        "dead_export",
        "over_exported",
        "dead_symbol",
        "unused_import",
        "unused_local",
        "reexport_barrel",
    ],
    duplication: ["ast_clone", "subblock_clone", "helper_reinvention"],
    slop_correctness: [
        "syntax_error",
        "empty_catch",
        "log_and_swallow",
        "fallback_masking",
        "unreachable_code",
        "identical_branches",
        "tautological_guard",
        "passthrough_wrapper",
        "cognitive_complexity",
        "deep_nesting",
        "over_fragmentation",
        "param_bloat",
        "restating_comment",
        "ai_slop_comment",
        "placeholder_stub",
        "debug_log",
        "commented_code",
        "luau_deprecated_wait",
        "luau_instance_new_parent",
        "luau_untracked_connect",
        "luau_pcall_swallow",
        "floating_promise",
        "unsafe_sink",
        "hardcoded_secret",
    ],
    integrity_tests: [
        "broken_link",
        "broken_span",
        "phantom_dep",
        "unused_dep",
        "orphan_script",
        "orphan_fixture",
        "orphan_test",
        "untested_hub",
        "hollow_test",
        "monolith_accretion",
        "test_only",
        "test_skip",
        "test_sleep",
        "tautological_assert",
        "env_var_drift",
    ],
};
export const RULE_CATEGORY_MAP = Object.freeze(
    Object.fromEntries(Object.entries(RULES_BY_DIMENSION).flatMap(([dim, rules]) => rules.map((r) => [r, dim]))),
);

const SCRIPT_PATH_RE = /(?:^|\/)(?:scripts|bin|tools|hack|bench|migrations)\/[^/]+$|^[^/]+\.sh$/i;
const BENCH_SUBDIR_RE = /(?:^|\/)(?:bench|benchmarks|_?examples|migrations)\//i;
const ARCHIVE_OR_FIXTURE_RE = /(?:^|\/)(?:archive|archives|fixtures|__fixtures__|testdata|__snapshots__)\//i;
const CONFIG_FILE_RE =
    /(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|jsconfig\.json|vite\.config\.[^/]+|vitest\.config\.[^/]+|jest\.config\.[^/]+|webpack\.config\.[^/]+|rollup\.config\.[^/]+|eslint\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?|prettier\.config\.[^/]+|babel\.config\.[^/]+|postcss\.config\.[^/]+|tailwind\.config\.[^/]+|next\.config\.[^/]+|nuxt\.config\.[^/]+|svelte\.config\.[^/]+|astro\.config\.[^/]+|playwright\.config\.[^/]+|Cargo\.toml|pyproject\.toml|go\.mod|wally\.toml|flake\.nix|Makefile|Dockerfile|plexer\.json|\.plexer\.json)$/i;
const INLINE_WAIVER_RE = /(?:\/\/|#|\/\*|--)\s*plexer-ignore(?:\[([^\]]+)\])?\s*:\s*([^*\n]+?)(?:\*\/\s*)?$/i;

export function normPath(p) {
    return toPosixPath(String(p || "")).replace(/^\.\//, "");
}

export function classifyZone(filePath) {
    const p = normPath(filePath);
    if (!p) return "production";
    if (isDependencyPath(p)) return "vendor";
    if (isGeneratedPath(p)) return "generated";
    if (ARCHIVE_OR_FIXTURE_RE.test(p)) return "archive";
    if (BENCH_SUBDIR_RE.test(p)) return "script";
    if (isTestPath(p)) return "test";
    if (SCRIPT_PATH_RE.test(p)) return "script";
    if (CONFIG_FILE_RE.test(p)) return "config";
    return "production";
}

export function currentGitSha(repoRoot) {
    const raw = repoRoot ? git(resolve(repoRoot), ["rev-parse", "--short=12", "HEAD"]) : null;
    return raw?.trim() || null;
}

export function normalizeFinding(raw) {
    const line = Math.max(1, Number(raw.line ?? raw.startLine ?? raw.start_line ?? 1) || 1);
    const endLine = Math.max(line, Number(raw.endLine ?? raw.end_line ?? line) || line);
    const rawSev = String(raw.severity || "").toLowerCase();
    const rule = String(raw.rule || "unknown");
    const category =
        raw.category && VALID_DIMENSIONS.has(raw.category)
            ? raw.category
            : Object.hasOwn(RULE_CATEGORY_MAP, rule)
              ? RULE_CATEGORY_MAP[rule]
              : String(raw.category || "slop_correctness");
    return {
        rule,
        category,
        severity: VALID_SEVERITIES.has(rawSev) ? rawSev : "medium",
        file: normPath(raw.file || ""),
        line,
        endLine,
        symbol: raw.symbol ? String(raw.symbol) : null,
        message: String(raw.message || ""),
        waived: Boolean(raw.waived),
        waiverReason: raw.waiverReason ?? raw.waiver_reason ?? null,
        ...(raw.blastRadius ? { blastRadius: Number(raw.blastRadius) } : {}),
        ...(raw.meta ? { meta: raw.meta } : {}),
    };
}

export function dedupeAndSortFindings(findings) {
    const seen = new Set(),
        out = [];
    for (const raw of findings) {
        const f = normalizeFinding(raw);
        const key =
            f.rule === "phantom_dep"
                ? `${f.rule}\0${f.file}\0${f.line}\0${f.symbol ?? ""}`
                : `${f.rule}\0${f.file}\0${f.line}\0${f.symbol ?? ""}\0${f.message.slice(0, 80)}`;
        if (!seen.has(key)) {
            seen.add(key);
            out.push(f);
        }
    }
    return out.sort(
        (a, b) =>
            (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0) ||
            (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
            a.line - b.line ||
            (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0),
    );
}

export function parsePlexerIgnore(text) {
    const entries = [];
    if (typeof text !== "string" || !text.trim()) return entries;
    for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const hashIdx = trimmed.indexOf(" #");
        const body = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
        const reason = (hashIdx >= 0 ? trimmed.slice(hashIdx + 2).trim() : "") || ".plexerignore";
        if (!body) continue;
        let rule = "*",
            pattern = body;
        const colonMatch = /^([a-z0-9_*-]+):(.+)$/i.exec(body);
        if (colonMatch) {
            rule = colonMatch[1].trim();
            pattern = colonMatch[2].trim();
        } else {
            const wsMatch = /^([a-z0-9_*-]+)\s+(.+)$/i.exec(body);
            if (wsMatch) {
                const tok = wsMatch[1].trim();
                const tokLow = tok.toLowerCase();
                if (tok === "*" || Object.hasOwn(RULE_CATEGORY_MAP, tokLow) || VALID_DIMENSIONS.has(tokLow)) {
                    rule = tok;
                    pattern = wsMatch[2].trim();
                }
            }
        }
        if (pattern) entries.push({ rule, pattern, regex: globToRegExp(pattern), reason });
    }
    return entries;
}

function loadPlexerIgnore(repoRoot) {
    if (!repoRoot) return [];
    const file = join(resolve(repoRoot), ".plexerignore");
    try {
        return existsSync(file) ? parsePlexerIgnore(readFileSync(file, "utf8")) : [];
    } catch {
        return [];
    }
}

export function parseInlineWaivers(content) {
    const byLine = new Map();
    if (typeof content !== "string" || !content.includes("plexer-ignore")) return byLine;
    const lines = content.split(/\r?\n/);
    const addTarget = (ln, entry) => {
        let list = byLine.get(ln);
        if (!list) byLine.set(ln, (list = []));
        list.push(entry);
    };
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes("plexer-ignore")) continue;
        const m = INLINE_WAIVER_RE.exec(lines[i]);
        const reason = m ? String(m[2] || "").trim() : "";
        if (!m || reason.length < 3) continue;
        const rawRules = m[1]
            ? m[1]
                  .split(/[,\s]+/)
                  .map((r) => r.trim().toLowerCase())
                  .filter(Boolean)
            : ["*"];
        const entry = { rules: new Set(rawRules.length > 0 ? rawRules : ["*"]), reason };
        addTarget(i + 1, entry);
        if (!lines[i].slice(0, m.index).trim()) {
            for (let j = i + 1; j < Math.min(lines.length, i + 4); j++)
                if (lines[j].trim()) {
                    addTarget(j + 1, entry);
                    break;
                }
        }
    }
    return byLine;
}

export function applyWaivers(findings, { repoRoot = null, ignoreRules = null, fileContents = null } = {}) {
    const rules = ignoreRules ?? loadPlexerIgnore(repoRoot);
    const inlineCache = new Map();
    const absRoot = repoRoot ? resolve(repoRoot) : null;
    const realRoot = absRoot ? tryRealpath(absRoot) || absRoot : null;
    const getInline = (relFile) => {
        if (!relFile) return null;
        if (inlineCache.has(relFile)) return inlineCache.get(relFile);
        let text = fileContents?.get?.(relFile) ?? null;
        if (text === null && absRoot) {
            const safe = resolveSafeRepoFile(absRoot, realRoot, relFile, { allowDot: true });
            try {
                if (safe && existsSync(safe.realFile)) text = readFileSync(safe.realFile, "utf8");
            } catch {
                text = null;
            }
        }
        const parsed = text ? parseInlineWaivers(text) : null;
        inlineCache.set(relFile, parsed);
        return parsed;
    };
    return findings.map((raw) => {
        const f = normalizeFinding(raw);
        if (f.waived) return f;
        const rLow = f.rule.toLowerCase(),
            cLow = f.category.toLowerCase();
        const ignoreHit = rules.find(
            (r) =>
                (r.rule === "*" || r.rule.toLowerCase() === rLow || r.rule.toLowerCase() === cLow) &&
                r.regex.test(f.file),
        );
        if (ignoreHit) {
            f.waived = true;
            f.waiverReason = ignoreHit.reason;
            return f;
        }
        const inlineHit = (getInline(f.file)?.get(f.line) ?? []).find(
            (c) => c.rules.has("*") || c.rules.has(rLow) || c.rules.has(cLow),
        );
        if (inlineHit) {
            f.waived = true;
            f.waiverReason = inlineHit.reason;
        }
        return f;
    });
}

export function saveHealthRun(
    contextDir,
    { gitSha = null, scope = "repo", objectiveScore = 100, dimScores = {}, findings = [], waivedCount = 0 } = {},
) {
    if (!contextDir) return { runId: null, saved: false };
    try {
        const store = openSqliteStore(contextDir, { create: true });
        if (!store || store.readOnly) return { runId: null, saved: false };
        let runId = null;
        withSqliteTransaction(store, () => {
            runId = insertHealthRun(store, {
                createdAt: Date.now(),
                gitSha,
                scope,
                objectiveScore,
                dimScores,
                findingsCount: findings.length,
                waivedCount,
            });
            insertHealthFindingsBatch(
                store,
                runId,
                (Array.isArray(findings) ? findings : []).map((f) => {
                    const startLine = Math.max(1, Number(f.line ?? f.startLine ?? f.start_line ?? 1) || 1);
                    const endLine = Math.max(startLine, Number(f.endLine ?? f.end_line ?? startLine) || startLine);
                    return { ...f, line: startLine, startLine, start_line: startLine, endLine, end_line: endLine };
                }),
            );
            store.db
                .prepare(
                    "DELETE FROM health_findings WHERE run_id IN (SELECT id FROM health_runs WHERE scope = ? AND id NOT IN (SELECT id FROM health_runs WHERE scope = ? ORDER BY id DESC LIMIT 50))",
                )
                .run(scope, scope);
            store.db
                .prepare(
                    "DELETE FROM health_runs WHERE scope = ? AND id NOT IN (SELECT id FROM health_runs WHERE scope = ? ORDER BY id DESC LIMIT 50)",
                )
                .run(scope, scope);
        });
        return { runId, saved: true };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (process.env.PLEXER_DEBUG) process.stderr.write(`[plexer health] saveHealthRun failed: ${msg}\n`);
        return { runId: null, saved: false, error: msg };
    }
}

export function loadLatestHealthRun(contextDir, scope = null) {
    if (!contextDir) return null;
    try {
        const store = openSqliteStore(contextDir, { create: false, readOnly: true });
        const run = store ? getLatestHealthRun(store, scope) : null;
        if (!run) return null;
        const findings = getHealthFindings(store, run.id).map((r) => {
            const line = Math.max(1, Number(r.startLine ?? r.start_line ?? r.line ?? 1) || 1);
            const endLine = Math.max(line, Number(r.endLine ?? r.end_line ?? line) || line);
            return {
                id: r.id,
                rule: r.rule,
                category: r.category,
                severity: r.severity,
                file: r.file,
                line,
                endLine,
                symbol: r.symbol,
                message: r.message,
                waived: r.waived,
                waiverReason: r.waiverReason,
            };
        });
        return { run, findings };
    } catch {
        return null;
    }
}

function writeMetaJson(contextDir, key, value) {
    if (!contextDir) return false;
    try {
        const store = openSqliteStore(contextDir, { create: true });
        if (!store || store.readOnly) return false;
        withSqliteTransaction(store, () => setSqliteMeta(store, key, JSON.stringify(value)));
        return true;
    } catch (err) {
        if (err && typeof err === "object" && ("code" in err || "errcode" in err)) return false;
        throw err;
    }
}

function readMetaJson(contextDir, key) {
    if (!contextDir) return null;
    try {
        const store = openSqliteStore(contextDir, { create: false, readOnly: true });
        const raw = store ? getSqliteMeta(store, key) : null;
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function ensureHealthFileCacheTable(store) {
    if (!store?.db || ensuredHealthFileCacheDbs.has(store.db)) return;
    store.db.exec(HEALTH_FILE_CACHE_DDL);
    ensuredHealthFileCacheDbs.add(store.db);
}

function resolveCacheRowVersion(version) {
    if (typeof version === "number" && Number.isInteger(version)) return version;
    let h = 2166136261;
    const s = `${HEALTH_FILE_CACHE_VERSION}:${version ?? HEALTH_AST_CACHE_VERSION}`;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0 || 1;
}

function collectUpsertEntries(upserts) {
    const out = [];
    if (!upserts) return out;
    if (upserts instanceof Map) {
        for (const [rawPath, entry] of upserts.entries()) {
            const p = normPath(rawPath);
            if (p && entry != null) out.push([p, entry]);
        }
        return out;
    }
    if (Array.isArray(upserts)) {
        for (const item of upserts) {
            if (Array.isArray(item) && item.length >= 2) {
                const p = normPath(item[0]);
                if (p && item[1] != null) out.push([p, item[1]]);
            } else if (item && typeof item === "object" && item.path) {
                const p = normPath(item.path);
                if (!p) continue;
                const entry = item.payload !== undefined ? item.payload : item;
                out.push([p, entry, item.hash ?? item.h ?? null]);
            }
        }
        return out;
    }
    if (typeof upserts === "object") {
        for (const [rawPath, entry] of Object.entries(upserts)) {
            const p = normPath(rawPath);
            if (p && entry != null) out.push([p, entry]);
        }
    }
    return out;
}

export const saveReviewSnapshot = (contextDir, payload) => writeMetaJson(contextDir, REVIEW_META_KEY, payload);
export const loadReviewSnapshot = (contextDir) => readMetaJson(contextDir, REVIEW_META_KEY);

export function loadHealthAstCache(contextDir, opts = {}) {
    if (!contextDir) return null;
    const rowVersion = resolveCacheRowVersion(opts?.version);
    try {
        const store = openSqliteStore(contextDir, { create: false, readOnly: true });
        if (!store) return null;
        let rows = null;
        try {
            rows = prepareStmt(store, "SELECT path, hash, version, payload FROM health_file_cache").all();
        } catch (err) {
            if (!/no such table/i.test(String(err?.message ?? err))) return null;
        }
        if (Array.isArray(rows) && rows.length > 0) {
            const files = {};
            let matched = 0;
            for (const row of rows) {
                if (Number(row.version) !== rowVersion) continue;
                try {
                    const parsed = JSON.parse(row.payload);
                    if (parsed && typeof parsed === "object") {
                        if (parsed.h === undefined && row.hash) parsed.h = row.hash;
                        files[row.path] = parsed;
                        matched++;
                    }
                } catch {
                    /* skip corrupt row */
                }
            }
            return matched > 0 ? files : null;
        }
        if (
            opts?.version != null &&
            opts.version !== HEALTH_AST_CACHE_VERSION &&
            opts.version !== HEALTH_FILE_CACHE_VERSION
        ) {
            return null;
        }
        const raw = getSqliteMeta(store, HEALTH_AST_CACHE_META_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed?.version === HEALTH_AST_CACHE_VERSION && parsed.files && typeof parsed.files === "object"
            ? parsed.files
            : null;
    } catch (err) {
        if (err instanceof SyntaxError || (err && typeof err === "object" && ("code" in err || "errcode" in err)))
            return null;
        throw err;
    }
}

export function saveHealthAstCacheDelta(contextDir, upserts, deletedPaths = [], opts = {}) {
    if (!contextDir) return false;
    const rows = collectUpsertEntries(upserts);
    const deletes = [];
    if (deletedPaths) {
        for (const rawDel of deletedPaths) {
            const p = normPath(rawDel);
            if (p) deletes.push(p);
        }
    }
    if (rows.length === 0 && deletes.length === 0) return true;
    const rowVersion = resolveCacheRowVersion(opts?.version);
    try {
        const store = openSqliteStore(contextDir, { create: true });
        if (!store || store.readOnly) return false;
        ensureHealthFileCacheTable(store);
        withSqliteTransaction(store, () => {
            if (rows.length > 0) {
                const upsertStmt = prepareStmt(
                    store,
                    "INSERT OR REPLACE INTO health_file_cache(path, hash, version, payload) VALUES (?, ?, ?, ?)",
                );
                for (const [p, entry, explicitHash] of rows) {
                    const hash = String(explicitHash ?? entry?.h ?? entry?.hash ?? "");
                    const payload = typeof entry === "string" ? entry : JSON.stringify(entry);
                    upsertStmt.run(p, hash, rowVersion, payload);
                }
            }
            if (deletes.length > 0) {
                const delStmt = prepareStmt(store, "DELETE FROM health_file_cache WHERE path = ?");
                for (const p of deletes) delStmt.run(p);
            }
        });
        return true;
    } catch (err) {
        if (err && typeof err === "object" && ("code" in err || "errcode" in err)) return false;
        throw err;
    }
}

function parseDimScoresSafe(raw) {
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

export function loadHealthTrend(contextDir, { scope = "repo", limit = 10 } = {}) {
    const empty = {
        scope,
        runs: [],
        latest: null,
        previous: null,
        scoreDelta: 0,
        findingsDelta: 0,
        direction: "initial",
    };
    if (!contextDir) return empty;
    const cap = Math.max(1, Math.min(200, Number(limit) || 10));
    try {
        const store = openSqliteStore(contextDir, { create: false, readOnly: true });
        if (!store) return empty;
        let rows;
        try {
            rows =
                scope != null
                    ? prepareStmt(
                          store,
                          "SELECT id, created_at, git_sha, scope, objective_score, dim_scores_json, findings_count, waived_count FROM health_runs WHERE scope = ? ORDER BY id DESC LIMIT ?",
                      ).all(scope, cap)
                    : prepareStmt(
                          store,
                          "SELECT id, created_at, git_sha, scope, objective_score, dim_scores_json, findings_count, waived_count FROM health_runs ORDER BY id DESC LIMIT ?",
                      ).all(cap);
        } catch (err) {
            if (/no such table/i.test(String(err?.message ?? err))) return empty;
            throw err;
        }
        if (!Array.isArray(rows) || rows.length === 0) return empty;
        const runs = rows.reverse().map((r) => {
            const findingsCount = Number(r.findings_count);
            const waivedCount = Number(r.waived_count);
            return {
                id: Number(r.id),
                createdAt: Number(r.created_at),
                gitSha: r.git_sha ?? null,
                scope: r.scope ?? null,
                objectiveScore: Number(r.objective_score),
                dimScores: parseDimScoresSafe(r.dim_scores_json),
                findingsCount,
                waivedCount,
                activeCount: Math.max(0, findingsCount - waivedCount),
            };
        });
        const latest = runs[runs.length - 1];
        const previous = runs.length > 1 ? runs[runs.length - 2] : null;
        if (!previous) {
            return {
                scope,
                runs,
                latest,
                previous: null,
                scoreDelta: 0,
                findingsDelta: 0,
                totalFindingsDelta: 0,
                direction: "initial",
            };
        }
        const scoreDelta = Math.round((latest.objectiveScore - previous.objectiveScore) * 10) / 10;
        const findingsDelta = latest.activeCount - previous.activeCount;
        const totalFindingsDelta = latest.findingsCount - previous.findingsCount;
        let direction = "stable";
        if (scoreDelta > 0) direction = "improving";
        else if (scoreDelta < 0) direction = "regressing";
        else if (findingsDelta < 0) direction = "improving";
        else if (findingsDelta > 0) direction = "regressing";
        return { scope, runs, latest, previous, scoreDelta, findingsDelta, totalFindingsDelta, direction };
    } catch {
        return empty;
    }
}

function lookupFileMetric(source, normFile, rawFile) {
    if (!source) return null;
    const keys = normFile && rawFile && normFile !== rawFile ? [normFile, rawFile] : [normFile || rawFile];
    for (const k of keys) {
        if (!k) continue;
        let raw;
        if (source instanceof Map) {
            if (!source.has(k)) continue;
            raw = source.get(k);
        } else if (typeof source === "object") {
            if (!Object.hasOwn(source, k)) continue;
            raw = source[k];
        } else {
            return null;
        }
        if (typeof raw === "number") return Number.isFinite(raw) ? Math.max(0, raw) : null;
        if (raw && typeof raw === "object") {
            const val = raw.churnScore ?? raw.commits ?? raw.count ?? raw.value;
            return typeof val === "number" && Number.isFinite(val) ? Math.max(0, val) : null;
        }
    }
    return null;
}

function lookupUncovered(source, normFile, rawFile) {
    if (!source) return false;
    const keys = normFile && rawFile && normFile !== rawFile ? [normFile, rawFile] : [normFile || rawFile];
    for (const k of keys) {
        if (!k) continue;
        if (source instanceof Set) {
            if (source.has(k)) return true;
        } else if (source instanceof Map) {
            if (source.has(k)) return Boolean(source.get(k));
        } else if (typeof source === "object" && Object.hasOwn(source, k)) return Boolean(source[k]);
    }
    return false;
}

export function rankFindingsByRisk(findings, { churnByFile = null, fanInByFile = null, uncoveredFiles = null } = {}) {
    if (!Array.isArray(findings) || findings.length === 0) return [];
    const uncoveredLookup = Array.isArray(uncoveredFiles)
        ? new Set(uncoveredFiles.map((p) => normPath(p)))
        : uncoveredFiles;
    const ranked = findings.map((f) => {
        const rawFile = String(f?.file || "");
        const file = normPath(rawFile);
        const sevKey = String(f?.severity || "").toLowerCase();
        const sevWeight = RISK_SEVERITY_WEIGHT[sevKey] ?? RISK_SEVERITY_WEIGHT.medium;

        const hasChurn = churnByFile != null;
        const churn = hasChurn
            ? (lookupFileMetric(churnByFile, file, rawFile) ?? 0)
            : typeof f?.meta?.churn === "number" && Number.isFinite(f.meta.churn)
              ? Math.max(0, f.meta.churn)
              : 0;

        const hasFanIn = fanInByFile != null;
        const fanIn = hasFanIn
            ? (lookupFileMetric(fanInByFile, file, rawFile) ?? 0)
            : typeof f?.meta?.fanIn === "number" && Number.isFinite(f.meta.fanIn)
              ? Math.max(0, f.meta.fanIn)
              : 0;

        const hasUncovered = uncoveredLookup != null;
        const uncovered = hasUncovered ? lookupUncovered(uncoveredLookup, file, rawFile) : Boolean(f?.meta?.uncovered);

        const rawRisk =
            sevWeight * (1 + Math.log2(1 + churn)) * (1 + 0.5 * Math.log2(1 + fanIn)) * (uncovered ? 1.35 : 1);
        const riskScore = Math.round(rawRisk * 10) / 10;

        let nextMeta = f?.meta && typeof f.meta === "object" ? { ...f.meta } : null;
        if (hasChurn || hasFanIn || hasUncovered) {
            nextMeta ??= {};
            if (hasChurn) nextMeta.churn = churn;
            if (hasFanIn) nextMeta.fanIn = fanIn;
            if (hasUncovered) nextMeta.uncovered = uncovered;
        }
        return {
            ...f,
            riskScore,
            ...(nextMeta ? { meta: nextMeta } : {}),
        };
    });

    return ranked.sort(
        (a, b) =>
            (b.introduced === true ? 1 : 0) - (a.introduced === true ? 1 : 0) ||
            b.riskScore - a.riskScore ||
            (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0) ||
            (String(a.file || "") < String(b.file || "") ? -1 : String(a.file || "") > String(b.file || "") ? 1 : 0) ||
            (Number(a.line) || 0) - (Number(b.line) || 0),
    );
}
