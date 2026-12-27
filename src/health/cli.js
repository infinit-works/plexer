/**
 * 7-verb `plexer health` CLI parser and dispatcher (`src/health/cli.js`).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { refExists } from "../blast/diff.js";
import {
    formatHealthFix,
    formatHealthJson,
    formatHealthNext,
    formatHealthReview,
    formatHealthSarif,
    formatHealthText,
    formatHealthTree,
    formatHealthTrend,
} from "./format.js";
import {
    runHealthCheck,
    runHealthFix,
    runHealthNext,
    runHealthReview,
    runHealthScan,
    runHealthTree,
    runHealthTrend,
} from "./index.js";
import { evaluateRatchet } from "./regression.js";
import { evaluateFailThreshold } from "./scoring.js";

const VERBS = new Set(["scan", "check", "tree", "fix", "next", "review", "trend"]);
const VALID_FORMATS = new Set(["text", "json", "sarif", "compact"]);
const VALID_SORTS = new Set(["issues", "loc", "coupling", "churn"]);

const HEALTH_HELP = `Usage: plexer health [verb] [options]

Verbs:
  [path] | scan [path]           Deterministic 5-dimension codebase health scan ($0)
  check [base]                   Fast (<150ms) diff-scoped anti-slop & integrity gate
  tree [dir]                     Directory/file hotspot tree (--depth, --sort, --detail)
  fix [rule]                     Safe AST autofixers (--dry-run default, --apply to write, --test, --rollback-on-fail)
  next [--limit n]               Highest-ROI remediation queue ordered by severity × blast × fixability
  review [--prepare|--import f]  Decoupled 5-lens graph-verified qualitative review
  trend                          Score & debt velocity across recent saved runs

Options:
  --diff [base]                  Scope scan/review to git diff
  --new-only                     In check: evaluate --fail-on strictly against diff-introduced findings
  --ratchet                      In check: fail if any new finding is introduced or score drops below baseline
  --include-preexisting          In check: show collapsed pre-existing findings alongside introduced regressions
  --test / --rollback-on-fail    In fix: run coupled plexer test after apply (and revert on failure)
  --in, --path <paths...>        Restrict to one or more repo paths/prefixes
  --only, --category <cats>      Filter by dimension or rule (comma-separated)
  --rule <rules>                 Filter findings by rule ID(s) (comma-separated, repeatable)
  --severity <sev>               Filter findings at or above severity (critical|high|medium|low|info)
  --group-by <dim>               Group findings by rule | file | category (works with --summary)
  --top, --limit <n>             Max active findings shown in text output (default 25)
  --summary                      Show score & dimension bars only
  --fail-on <sev>                Exit 1 if active findings >= severity (critical|high|medium|low|info)
  -f, --format <fmt>             Output format: text | compact | json | sarif
  --json                         Alias for --format json
  --dir <path>                   Override plexer context directory
  --save / --no-save             Persist (or skip persisting) snapshot to SQLite
  --no-refresh                   Skip automatic graph refresh before scanning
  --stateless                    Do not write snapshot to SQLite
  --apply / --dry-run            Write (or preview) AST autofixes
  --depth <n>                    Tree depth (default 2)
  --sort <metric>                Tree sort: issues | loc | coupling | churn
  --detail                       Show per-file issues inside tree output
  --prepare                      Emit bounded 5-lens qualitative review prompt
  --import <file|->              Graph-verify & import qualitative review JSON (file resolves relative to cwd, max 10 MB)
  -h, --help                     Show this help
`;

function writeStream(stream, text, fallback) {
    if (!text) return;
    if (typeof stream === "function") stream(text);
    else if (typeof stream?.write === "function") stream.write(text);
    else fallback.write(text);
}

const BOOL_FLAGS = {
    "-h": (o) => {
        o.help = true;
    },
    "--help": (o) => {
        o.help = true;
    },
    "--json": (o) => {
        o.format = "json";
    },
    "--summary": (o) => {
        o.summary = true;
    },
    "--compact": (o) => {
        o.compact = true;
        if (!o.topExplicit) o.top = 15;
    },
    "--save": (o) => {
        o.save = true;
    },
    "--no-save": (o) => {
        o.save = false;
    },
    "--no-refresh": (o) => {
        o.noRefresh = true;
    },
    "--stateless": (o) => {
        o.stateless = true;
    },
    "--apply": (o) => {
        o.apply = true;
        o.dryRun = false;
    },
    "--dry-run": (o) => {
        o.dryRun = true;
        o.apply = false;
    },
    "--detail": (o) => {
        o.detail = true;
    },
    "--prepare": (o) => {
        o.prepare = true;
    },
    "--new-only": (o) => {
        o.newOnly = true;
    },
    "--ratchet": (o) => {
        o.ratchet = true;
    },
    "--include-preexisting": (o) => {
        o.includePreexisting = true;
    },
    "--test": (o) => {
        o.test = true;
    },
    "--rollback-on-fail": (o) => {
        o.rollbackOnFail = true;
    },
};

const VALUE_FLAGS = [
    "--diff",
    "--in",
    "--path",
    "--only",
    "--category",
    "--dimension",
    "--dimensions",
    "--rule",
    "--severity",
    "--group-by",
    "--top",
    "--limit",
    "--depth",
    "--fail-on",
    "--format",
    "-f",
    "--sort",
    "--import",
    "--dir",
];
const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);
const VALID_GROUP_BY = new Set(["rule", "file", "category"]);
const ALL_KNOWN_FLAGS = [...Object.keys(BOOL_FLAGS), ...VALUE_FLAGS];
const UNKNOWN_FLAG_HINTS = {
    "--clear":
        "To avoid persisting snapshots, use `--stateless` or `--no-save`; to rebuild the graph index, run `plexer build --no-reuse`.",
    "--reset":
        "To avoid persisting snapshots, use `--stateless` or `--no-save`; to rebuild the graph index, run `plexer build --no-reuse`.",
    "--clean":
        "To avoid persisting snapshots, use `--stateless` or `--no-save`; to rebuild the graph index, run `plexer build --no-reuse`.",
    "--purge":
        "To avoid persisting snapshots, use `--stateless` or `--no-save`; to rebuild the graph index, run `plexer build --no-reuse`.",
    "--no-cache": "Use `--stateless` (skip SQLite writes) or `--no-refresh` (skip graph refresh).",
    "--nosave": "Did you mean `--no-save` or `--stateless`?",
    "--no-persist": "Did you mean `--no-save` or `--stateless`?",
    "--dry": "Did you mean `--dry-run` (for `plexer health fix`)?",
    "--fix": "Use the `fix` verb: `plexer health fix [rule] [--dry-run|--apply]`.",
    "--autofix": "Use the `fix` verb: `plexer health fix [rule] [--dry-run|--apply]`.",
    "--write": "Use `plexer health fix --apply` to write safe AST autofixes.",
    "--tree": "Use the `tree` verb: `plexer health tree [--depth N] [--sort issues|loc|coupling|churn]`.",
    "--check": "Use the `check` verb: `plexer health check [base] [--fail-on SEV]`.",
    "--review": "Use the `review` verb: `plexer health review [--prepare|--import <file>]`.",
    "--trend": "Use the `trend` verb: `plexer health trend`.",
    "--history": "Use the `trend` verb: `plexer health trend`.",
    "--filter": "Did you mean `--only <cats>` or `--category <cats>`?",
    "--rules": "Did you mean `--rule <rules>` or `--only <cats>`?",
    "--dim": "Did you mean `--only <dimension>`?",
    "--max": "Did you mean `--top <n>` or `--limit <n>`?",
    "--count": "Did you mean `--top <n>` or `--limit <n>`?",
    "--output": "Did you mean `--format text|json|sarif`?",
    "--out": "Did you mean `--format text|json|sarif`?",
    "--sarif": "Did you mean `--format sarif`?",
    "--files": "Did you mean `--in <paths...>` or `--path <paths...>`?",
    "--scope": "Did you mean `--in <paths...>` or `--diff [base]`?",
};

function editDistance(a, b) {
    const m = a.length,
        n = b.length;
    if (Math.abs(m - n) > 2) return 3;
    const prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        let diag = prev[0];
        prev[0] = i;
        for (let j = 1; j <= n; j++) {
            const tmp = prev[j];
            prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
            diag = tmp;
        }
    }
    return prev[n];
}

function formatUnknownHealthOptionError(tok) {
    const flagName = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
    const lower = flagName.toLowerCase();
    let hint = UNKNOWN_FLAG_HINTS[lower] || "";
    if (!hint && lower.length >= 3) {
        let best = null,
            bestDist = 3;
        for (const cand of ALL_KNOWN_FLAGS) {
            const d = editDistance(lower, cand);
            if (d < bestDist) {
                bestDist = d;
                best = cand;
            }
        }
        if (best) hint = `Did you mean \`${best}\`?`;
    }
    const hintPart = hint ? ` ${hint}` : "";
    return `Unknown health option "${tok}".${hintPart} Valid verbs: scan, check, tree, fix, next, review, trend. Common flags: --diff, --in, --only, --top, --summary, --fail-on, --format, --save/--no-save, --stateless, --no-refresh, --apply/--dry-run. Run \`plexer health --help\`.`;
}

function expandHealthRawArgs(rawArgs) {
    const args = [];
    for (const raw of Array.isArray(rawArgs) ? rawArgs : []) {
        const s = String(raw);
        const eq = s.startsWith("--") ? s.indexOf("=") : -1;
        if (eq > 2 && VALUE_FLAGS.includes(s.slice(0, eq))) args.push(s.slice(0, eq), s.slice(eq + 1));
        else args.push(s);
    }
    return args;
}

function createDefaultHealthOpts(defaultJson) {
    return {
        verb: "scan",
        positionals: [],
        diff: false,
        base: undefined,
        in: [],
        only: undefined,
        rule: [],
        severity: undefined,
        groupBy: undefined,
        top: 25,
        topExplicit: false,
        summary: false,
        compact: false,
        failOn: undefined,
        format: defaultJson ? "json" : "text",
        save: undefined,
        noRefresh: false,
        stateless: false,
        apply: false,
        dryRun: true,
        newOnly: false,
        ratchet: false,
        includePreexisting: false,
        test: false,
        rollbackOnFail: false,
        depth: 2,
        sort: "issues",
        detail: false,
        prepare: false,
        importFile: undefined,
        help: false,
        contextDir: undefined,
    };
}

function readFlagValue(state, flag, allowDash = false) {
    const next = state.args[state.idx + 1];
    if (state.idx + 1 >= state.args.length || (next.startsWith("-") && !(allowDash && next === "-"))) {
        return { error: `Flag ${flag} requires a value.` };
    }
    state.idx++;
    return { value: next };
}

function parsePositiveIntFlag(state, flag, field) {
    const r = readFlagValue(state, flag);
    if (r.error) return r;
    const n = Number(r.value);
    if (!Number.isInteger(n) || n < 1) return { error: `Invalid ${flag} value "${r.value}".` };
    state.opts[field] = n;
    if (field === "top") state.opts.topExplicit = true;
    return null;
}

function parseEnumFlag(state, { flag, field, valid, allowed }) {
    const r = readFlagValue(state, flag);
    if (r.error) return r;
    const val = r.value.toLowerCase();
    if (!valid.has(val)) return { error: `Invalid ${flag} "${r.value}" — allowed: ${allowed}.` };
    state.opts[field] = val;
    return null;
}

function parseDiffFlag(state) {
    if (state.idx + 1 < state.args.length && !state.args[state.idx + 1].startsWith("-")) {
        state.opts.diff = state.opts.base = state.args[++state.idx];
    } else {
        state.opts.diff = true;
    }
    return null;
}

function parseInPathsFlag(state, tok) {
    let count = 0;
    while (state.idx + 1 < state.args.length && !state.args[state.idx + 1].startsWith("-")) {
        state.opts.in.push(state.args[++state.idx]);
        count++;
    }
    return count === 0 ? { error: `Flag ${tok} requires at least one path.` } : null;
}

function parseRuleListFlag(state) {
    const r = readFlagValue(state, "--rule");
    if (r.error) return r;
    for (const part of String(r.value).split(",")) {
        const s = part.trim();
        if (s) state.opts.rule.push(s);
    }
    return null;
}

function parseStringFieldFlag(state, flag, field, allowDash = false) {
    const r = readFlagValue(state, flag, allowDash);
    if (r.error) return r;
    state.opts[field] = r.value;
    return null;
}

const VALUE_FLAG_HANDLERS = {
    "--diff": (st) => parseDiffFlag(st),
    "--in": (st, tok) => parseInPathsFlag(st, tok),
    "--path": (st, tok) => parseInPathsFlag(st, tok),
    "--only": (st, tok) => parseStringFieldFlag(st, tok, "only"),
    "--category": (st, tok) => parseStringFieldFlag(st, tok, "only"),
    "--dimension": (st, tok) => parseStringFieldFlag(st, tok, "only"),
    "--dimensions": (st, tok) => parseStringFieldFlag(st, tok, "only"),
    "--rule": (st) => parseRuleListFlag(st),
    "--severity": (st) =>
        parseEnumFlag(st, {
            flag: "--severity",
            field: "severity",
            valid: VALID_SEVERITIES,
            allowed: "critical, high, medium, low, info",
        }),
    "--group-by": (st) =>
        parseEnumFlag(st, {
            flag: "--group-by",
            field: "groupBy",
            valid: VALID_GROUP_BY,
            allowed: "rule, file, category",
        }),
    "--top": (st, tok) => parsePositiveIntFlag(st, tok, "top"),
    "--limit": (st, tok) => parsePositiveIntFlag(st, tok, "top"),
    "--depth": (st) => parsePositiveIntFlag(st, "--depth", "depth"),
    "--fail-on": (st) => parseStringFieldFlag(st, "--fail-on", "failOn"),
    "--format": (st) => {
        const err = parseEnumFlag(st, {
            flag: "--format",
            field: "format",
            valid: VALID_FORMATS,
            allowed: "text, compact, json, sarif",
        });
        if (!err && st.opts.format === "compact") {
            st.opts.format = "text";
            st.opts.compact = true;
            if (!st.opts.topExplicit) st.opts.top = 15;
        }
        return err;
    },
    "-f": (st) => {
        const err = parseEnumFlag(st, {
            flag: "--format",
            field: "format",
            valid: VALID_FORMATS,
            allowed: "text, compact, json, sarif",
        });
        if (!err && st.opts.format === "compact") {
            st.opts.format = "text";
            st.opts.compact = true;
            if (!st.opts.topExplicit) st.opts.top = 15;
        }
        return err;
    },
    "--sort": (st) =>
        parseEnumFlag(st, {
            flag: "--sort",
            field: "sort",
            valid: VALID_SORTS,
            allowed: "issues, loc, coupling, churn",
        }),
    "--import": (st) => parseStringFieldFlag(st, "--import", "importFile", true),
    "--dir": (st) => parseStringFieldFlag(st, "--dir", "contextDir"),
};

export function parseHealthArgs(rawArgs = [], defaultJson = false) {
    const args = expandHealthRawArgs(rawArgs);
    const opts = createDefaultHealthOpts(defaultJson);
    const state = { args, idx: 0, opts };
    if (args.length > 0 && VERBS.has(args[0])) {
        opts.verb = args[0];
        state.idx = 1;
    }
    for (; state.idx < args.length; state.idx++) {
        const tok = args[state.idx];
        if (Object.hasOwn(BOOL_FLAGS, tok)) {
            BOOL_FLAGS[tok](opts);
            continue;
        }
        if (Object.hasOwn(VALUE_FLAG_HANDLERS, tok)) {
            const err = VALUE_FLAG_HANDLERS[tok](state, tok);
            if (err) return err;
            continue;
        }
        if (tok.startsWith("-")) return { error: formatUnknownHealthOptionError(tok) };
        opts.positionals.push(tok);
    }
    return { opts };
}

const SEV_RANK_FILTER = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3, info: 4 });

function applyTriageFilters(res, opts) {
    if (!res || (!opts.rule?.length && !opts.severity)) return res;
    const ruleSet = opts.rule?.length ? new Set(opts.rule.map((r) => r.toLowerCase())) : null;
    const maxSevRank = opts.severity ? (SEV_RANK_FILTER[opts.severity] ?? 4) : 4;
    const matches = (f) => {
        if (ruleSet && !ruleSet.has(String(f.rule || "").toLowerCase())) return false;
        if (opts.severity && (SEV_RANK_FILTER[String(f.severity || "low").toLowerCase()] ?? 4) > maxSevRank)
            return false;
        return true;
    };
    const findings = (res.findings ?? []).filter(matches);
    const activeCount = findings.filter((f) => !f.waived).length;
    const filters = {
        ...(opts.rule?.length ? { rule: [...opts.rule] } : {}),
        ...(opts.severity ? { severity: opts.severity } : {}),
    };
    const next = { ...res, findings, filtered: true, filteredCount: activeCount, filters };
    if (Array.isArray(res.introducedFindings)) {
        const introducedFindings = res.introducedFindings.filter(matches);
        next.introducedFindings = introducedFindings;
        next.introducedCount = introducedFindings.filter((f) => !f.waived).length;
        next.preExistingCount = findings.filter((f) => !f.introduced && !f.waived).length;
    }
    if (opts.failOn) {
        const failTarget = opts.newOnly && Array.isArray(next.introducedFindings) ? next.introducedFindings : findings;
        next.failCheck = evaluateFailThreshold(failTarget, opts.failOn);
    }
    if (res.ratchet?.active || opts.ratchet || opts.newOnly) {
        const nextRatchet = evaluateRatchet({ ...next, failOn: opts.failOn }, res.baseline ?? null, {
            ratchet: Boolean(opts.ratchet),
            newOnly: Boolean(opts.newOnly),
            failOn: opts.failOn,
        });
        // Preserve unfiltered baseline score-drop failures even when --rule/--severity narrows displayed findings.
        const scoreDropReasons = (res.ratchet?.reasons ?? []).filter((r) => /^objective score dropped/i.test(r));
        if (
            scoreDropReasons.length > 0 &&
            nextRatchet.active &&
            !nextRatchet.reasons.some((r) => /^objective score dropped/i.test(r))
        ) {
            nextRatchet.reasons.push(...scoreDropReasons);
            nextRatchet.passed = false;
            if (nextRatchet.scoreDelta == null && res.ratchet?.scoreDelta != null)
                nextRatchet.scoreDelta = res.ratchet.scoreDelta;
        }
        next.ratchet = nextRatchet;
    }
    return next;
}

function isPathSyntaxArg(tok) {
    return typeof tok === "string" && (tok.includes("/") || /\.[a-z0-9]{1,6}$/i.test(tok));
}

function resolveCheckPositionals(repoRoot, opts) {
    let base = opts.base;
    const inList = [...opts.in];
    for (const tok of opts.positionals) {
        if (tok && existsSync(resolve(repoRoot, tok))) inList.push(tok);
        else if (base === undefined && refExists(repoRoot, tok)) base = tok;
        else if (isPathSyntaxArg(tok)) inList.push(tok);
        else if (base === undefined) base = tok;
        else inList.push(tok);
    }
    return { base, inList };
}

function emitScanOrCheck(res, opts, stdout, stderr) {
    if (res.failCheck?.invalid) {
        writeStream(
            stderr,
            `plexer health: invalid --fail-on severity "${res.failCheck.threshold}".\n`,
            process.stderr,
        );
        return 2;
    }
    const filtered = applyTriageFilters(res, opts);
    const out =
        opts.format === "json"
            ? formatHealthJson(filtered, { summary: opts.summary, groupBy: opts.groupBy, top: opts.top })
            : opts.format === "sarif"
              ? formatHealthSarif(filtered)
              : formatHealthText(filtered, {
                    top: opts.top,
                    summary: opts.summary,
                    compact: Boolean(opts.compact),
                    groupBy: opts.groupBy,
                    includePreexisting: Boolean(opts.includePreexisting),
                });
    writeStream(stdout, out, process.stdout);
    const ratchetFailed = Boolean(filtered.ratchet?.active && filtered.ratchet.passed === false);
    return filtered.failCheck?.failed || ratchetFailed ? 1 : 0;
}

export async function runHealthCli(args = [], ctx = {}) {
    const stdout = ctx.stdout ?? process.stdout,
        stderr = ctx.stderr ?? process.stderr;
    const repoRoot = resolve(ctx.repoRoot ?? ctx.cwd ?? process.cwd());
    const parsed = parseHealthArgs(args, Boolean(ctx.json));
    if (parsed.error) {
        writeStream(stderr, `plexer health: ${parsed.error}\n`, process.stderr);
        return 2;
    }
    const { opts } = parsed;
    if (opts.help) {
        writeStream(stdout, HEALTH_HELP, process.stdout);
        return 0;
    }
    const contextDir = opts.contextDir ?? ctx.contextDir;

    try {
        if (!opts.noRefresh && opts.verb !== "trend") await ctx.refresh?.();
        if (opts.verb === "scan") {
            if (!opts.diff && (opts.ratchet || opts.newOnly)) {
                const flags = [opts.ratchet && "--ratchet", opts.newOnly && "--new-only"].filter(Boolean).join(" / ");
                writeStream(
                    stderr,
                    `plexer health: ${flags} requires \`--diff\` or the \`check\` subcommand.\n`,
                    process.stderr,
                );
                return 2;
            }
            const inList = [...opts.in, ...opts.positionals];
            return emitScanOrCheck(
                await runHealthScan(repoRoot, {
                    contextDir,
                    diff: opts.diff,
                    base: opts.base,
                    in: inList.length > 0 ? inList : undefined,
                    only: opts.only,
                    failOn: opts.failOn,
                    save: opts.save,
                    stateless: opts.stateless,
                    newOnly: opts.newOnly,
                    ratchet: opts.ratchet,
                }),
                opts,
                stdout,
                stderr,
            );
        }
        if (opts.verb === "check") {
            const { base, inList } = resolveCheckPositionals(repoRoot, opts);
            return emitScanOrCheck(
                await runHealthCheck(repoRoot, {
                    contextDir,
                    base,
                    in: inList.length > 0 ? inList : undefined,
                    only: opts.only,
                    failOn: opts.failOn,
                    newOnly: opts.newOnly,
                    ratchet: opts.ratchet,
                    stateless: opts.stateless || opts.save === false,
                }),
                opts,
                stdout,
                stderr,
            );
        }
        if (opts.verb === "trend") {
            const res = runHealthTrend(repoRoot, { contextDir, limit: opts.top || 10 });
            writeStream(
                stdout,
                opts.format === "json" ? formatHealthJson(res) : formatHealthTrend(res),
                process.stdout,
            );
            return 0;
        }
        if (opts.verb === "tree") {
            const res = await runHealthTree(repoRoot, {
                contextDir,
                dir: opts.positionals[0] ?? opts.in[0] ?? "",
                stateless: opts.stateless || opts.save === false,
            });
            writeStream(
                stdout,
                opts.format === "json"
                    ? formatHealthJson(res)
                    : formatHealthTree(res, { depth: opts.depth, sort: opts.sort, detail: opts.detail }),
                process.stdout,
            );
            return 0;
        }
        if (opts.verb === "next") {
            const inList = [...opts.in, ...opts.positionals];
            const res = await runHealthNext(repoRoot, {
                contextDir,
                in: inList.length > 0 ? inList : undefined,
                only: opts.only,
                limit: opts.top || 5,
            });
            writeStream(stdout, opts.format === "json" ? formatHealthJson(res) : formatHealthNext(res), process.stdout);
            return 0;
        }
        if (opts.verb === "fix") {
            const requestedRules = [...(opts.positionals[0] ? [opts.positionals[0]] : []), ...opts.rule];
            const res = await runHealthFix(repoRoot, {
                contextDir,
                rule: requestedRules.length === 1 ? requestedRules[0] : null,
                rules: requestedRules.length > 1 ? requestedRules : null,
                only: opts.only,
                severity: opts.severity,
                in: opts.in.length > 0 ? opts.in : undefined,
                apply: opts.apply,
                test: opts.test,
                rollbackOnFail: opts.rollbackOnFail,
            });
            writeStream(stdout, opts.format === "json" ? formatHealthJson(res) : formatHealthFix(res), process.stdout);
            return res.ok ? 0 : 1;
        }
        if (opts.verb === "review") {
            let importPayload = opts.importFile;
            const importFromStdin = importPayload === "-";
            let importIsPayload = importFromStdin;
            if (importFromStdin) {
                importPayload = typeof ctx.stdin === "string" ? ctx.stdin : readFileSync(0, "utf8");
            } else if (typeof importPayload === "string") {
                const trimmed = importPayload.trim();
                if (trimmed && !trimmed.startsWith("{") && !trimmed.startsWith("[")) {
                    try {
                        const reviewPath = resolve(ctx.cwd ? resolve(ctx.cwd) : repoRoot, trimmed);
                        const st = statSync(reviewPath);
                        if (!st.isFile()) throw Object.assign(new Error("Not a regular file"), { code: "EISDIR" });
                        if (st.size > 10 * 1024 * 1024) throw new Error("Review file exceeds 10 MB limit.");
                        importPayload = readFileSync(reviewPath, "utf8");
                        importIsPayload = true;
                    } catch (err) {
                        const detail =
                            err?.code === "ENOENT"
                                ? `Review file not found: ${trimmed}`
                                : `Unable to read review file "${trimmed}": ${err?.message || err}`;
                        if (opts.format === "json")
                            writeStream(
                                stdout,
                                formatHealthJson({
                                    ok: false,
                                    mode: "import",
                                    error: detail,
                                    accepted: [],
                                    rejected: [],
                                }),
                                process.stdout,
                            );
                        else writeStream(stderr, `plexer health: ${detail}\n`, process.stderr);
                        return 1;
                    }
                }
            }
            const res = await runHealthReview(repoRoot, {
                contextDir,
                diff: opts.diff,
                base: opts.base,
                prepare: opts.prepare,
                importFile: importPayload,
                importFromStdin,
                importIsPayload,
                top: opts.top,
            });
            writeStream(
                stdout,
                opts.format === "json" ? formatHealthJson(res) : formatHealthReview(res),
                process.stdout,
            );
            return res.ok === false ? 1 : 0;
        }
        writeStream(stderr, `plexer health: unknown verb "${opts.verb}".\n`, process.stderr);
        return 2;
    } catch (err) {
        writeStream(stderr, `plexer health: ${err?.message || String(err)}\n`, process.stderr);
        return 1;
    }
}
