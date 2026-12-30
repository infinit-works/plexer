/** After a read or shell command: the lines that the agent has seen, and the files that changed. */
import { createHash } from "node:crypto";
import { existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { buildPlanExecutionHandoff, resolvePlanTargetFiles } from "../../agy/plan-handoff.js";
import {
    detectShellSourceRead,
    resolveSafeCdTarget,
    splitSafeChainedCommands,
    tokenizeShellSegment,
} from "../../agy/shell-rewrite.js";
import { recordConfirmedCoverage } from "../../../ask/coverage.js";
import { recordWorkingSetCheck } from "../../agy/working-set.js";
import { isLintOrBuildCommand } from "../../../exec/filters/lint.js";
import { isTestRunnerCommand } from "../../../exec/filters/tests.js";
import { detectGitSubcommand } from "../../../exec/filters/git.js";
import { shouldAutoCompressCommand } from "../../../exec/compress.js";
import { isWithinRoot, tryCloseSync, tryRealpath, tryStatSync } from "../../../util/fs.js";
import { contextDirFor, isSensitivePath } from "../../../util/paths.js";
import {
    AGY_READ_MAX_BYTES,
    AGY_READ_MAX_LINES,
    clearReadWarnings,
    computeBoundedLinesEndLine,
    invalidateEditedSpans,
    invalidateSpanIfModified,
    isOutsideRelativePath,
    mergeSpan,
    normalizeRelFile,
    resolveSafeRepoFile,
    stampSeenMtime,
    unquoteArg,
} from "../../../util/spans.js";
import { resolveBudgetTier } from "../../prompt/budget.js";
import { isIgnoredTouchedPath } from "../../agy-transcript.js";
import { labelPrefixForRepo, resolveHookMiddlewareCfg } from "../../agy-context.js";
import { PLAN_EXIT_TOOL_RE } from "../../tool-names.js";
import {
    adviseOnCommand,
    clearTurn0SeenKey,
    markEditMutationOnState,
    notifyFileEditedAsync,
    resolveRepoRel,
} from "./edit-blast.js";

const GIT_MUTATION_RE =
    /\bgit\s+(?:checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash\s+(?:pop|apply))\b/;
const RAW_PLEXER_CMD_RE =
    /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*)(?:env\s+(?:-[A-Za-z]+\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:npx\s+(?:--no-install\s+)?)?(?:node\s+\S*plexer\S*|(?:\S*\/)?plexer)\b/;
const RAW_TRUNC_OUTPUT_RE = /<truncated\s+\d+\s+of\s+\d+\s+bytes/i;
const RAW_TRUNC_MIN_BYTES = 10_000;
const RAW_TRUNC_NUDGE =
    "[plexer] Shell output exceeded 10 KB and truncated; run noisy git/build/test commands via `plexer exec -- <cmd>` or `plexer test`.";
const NOISY_GIT_SUBS = new Set(["log", "show", "diff"]);

const PLEXER_TEST_VALUE_FLAGS = new Set([
    "--base",
    "--budget",
    "--max-bytes",
    "--timeout",
    "--context-dir",
    "--dir",
    "--session",
    "-C",
]);
const PLEXER_TEST_NARROW_FLAGS = new Set([
    "-f",
    "--filter",
    "-k",
    "-g",
    "--grep",
    "--run",
    "-run",
    "-t",
    "--test-name-pattern",
    "--testNamePattern",
    "--exact",
]);
const PYTEST_VALUE_FLAGS = new Set([
    "-m",
    "-o",
    "--rootdir",
    "-c",
    "--confcutdir",
    "--maxfail",
    "-n",
    "--junitxml",
    "--tb",
    "--capture",
    "--log-level",
    "--durations",
    "-W",
    "--ignore",
    "--deselect",
    "--basetemp",
    "-p",
]);
const JS_TEST_VALUE_FLAGS = new Set([
    "-c",
    "--config",
    "--root",
    "--dir",
    "--reporter",
    "--outputFile",
    "--pool",
    "--maxWorkers",
    "--testTimeout",
    "--environment",
    "--project",
    "--setupFiles",
    "--coverageProvider",
    "--testPathIgnorePatterns",
]);
const JS_TEST_NARROW_FLAGS = new Set(["-t", "--testNamePattern", "--grep", "-g", "--exact", "--test-name-pattern"]);
const NODE_TEST_VALUE_FLAGS = new Set([
    "--test-reporter",
    "--test-reporter-destination",
    "--test-shard",
    "--test-timeout",
    "--test-concurrency",
    "-r",
    "--require",
    "--import",
    "--loader",
    "--conditions",
    "-C",
    "--env-file",
]);
const GO_TEST_VALUE_FLAGS = new Set([
    "-timeout",
    "-count",
    "-parallel",
    "-cpu",
    "-tags",
    "-bench",
    "-benchtime",
    "-fuzz",
    "-fuzztime",
    "-coverprofile",
    "-coverpkg",
    "-o",
    "-exec",
    "-ldflags",
    "-gcflags",
    "-mod",
    "-vet",
]);
const CARGO_TEST_VALUE_FLAGS = new Set([
    "--example",
    "--manifest-path",
    "--target",
    "--features",
    "--profile",
    "-j",
    "--jobs",
    "--color",
    "--message-format",
    "--target-dir",
]);
const CARGO_POST_DD_VALUE_FLAGS = new Set(["--test-threads", "--color", "--format", "--skip", "--logfile"]);

function extractShellOutputText(input) {
    const r = toolResult(input);
    if (typeof r === "string") return r;
    const primary = [r?.text, r?.content, r?.output, r?.output?.text].find((v) => typeof v === "string" && v);
    if (primary) return primary;
    const parts = [r?.stdout, r?.stderr].filter((v) => typeof v === "string" && v);
    return parts.join("\n");
}

function normalizeTestTargetPath(rawArg, execDir, repoRoot) {
    const clean = unquoteArg(rawArg).trim();
    if (!clean) return "";
    if (clean === "." || clean === "./") {
        const rel = normalizeRelFile(relative(resolve(repoRoot), resolve(execDir)));
        return !rel || rel === "." || isOutsideRelativePath(rel) ? "." : rel;
    }
    const loc = resolveRepoRel(repoRoot, resolve(execDir, clean));
    return loc ? loc.rel : normalizeRelFile(clean);
}

function stripFlagName(tok) {
    const eq = tok.indexOf("=");
    return eq > 0 ? { flag: tok.slice(0, eq), hasEq: true } : { flag: tok, hasEq: false };
}

function consumeEnvPrefix(tokens, idx, dir) {
    let cur = dir;
    let i = idx + 1;
    while (i < tokens.length) {
        if (tokens[i] === "-C" && i + 1 < tokens.length) {
            cur = resolveSafeCdTarget(cur, tokens[i + 1]) ?? cur;
            i += 2;
        } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
            i++;
        } else break;
    }
    return { dir: cur, nextIdx: i };
}

function unwrapRunnerTokens(tokens, startDir) {
    let dir = startDir;
    let i = 0;
    while (i < tokens.length) {
        const t = tokens[i];
        if (t === "env") {
            const envRes = consumeEnvPrefix(tokens, i, dir);
            dir = envRes.dir;
            i = envRes.nextIdx;
            continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
            i++;
            continue;
        }
        if (t === "npx" || t === "pnpx" || t === "bunx") {
            i += tokens[i + 1] === "--no-install" || tokens[i + 1] === "-y" || tokens[i + 1] === "--yes" ? 2 : 1;
            continue;
        }
        if (
            (t === "pnpm" || t === "yarn" || t === "uv" || t === "poetry") &&
            (tokens[i + 1] === "exec" || tokens[i + 1] === "run")
        ) {
            i += 2;
            continue;
        }
        break;
    }
    return { execDir: dir, rest: tokens.slice(i) };
}

function parsePlexerPostDash(args) {
    for (let i = 0; i < args.length; i++) {
        const t = args[i];
        const { flag, hasEq } = stripFlagName(t);
        if (PLEXER_TEST_NARROW_FLAGS.has(flag)) return true;
        if (CARGO_POST_DD_VALUE_FLAGS.has(flag) || PYTEST_VALUE_FLAGS.has(flag)) {
            if (!hasEq) i++;
        } else if (!t.startsWith("-")) {
            return true;
        }
    }
    return false;
}

function parsePlexerTestTokens(args, execDir, repoRoot) {
    if (args.includes("--dry-run")) return null;
    const dd = args.indexOf("--");
    const head = dd >= 0 ? args.slice(0, dd) : args;
    const targets = [];
    let all = false;
    let narrow = dd >= 0 && parsePlexerPostDash(args.slice(dd + 1));
    for (let i = 0; i < head.length; i++) {
        const t = head[i];
        const { flag, hasEq } = stripFlagName(t);
        if (flag === "--all") {
            all = true;
            continue;
        }
        if (PLEXER_TEST_NARROW_FLAGS.has(flag)) {
            narrow = true;
            if (!hasEq && flag !== "--exact") i++;
            continue;
        }
        if (PLEXER_TEST_VALUE_FLAGS.has(flag)) {
            if (!hasEq) i++;
            continue;
        }
        if (t.startsWith("-")) continue;
        const res = normalizePyTarget(t, execDir, repoRoot, false);
        narrow ||= res.narrow;
        if (res.norm) targets.push(res.norm);
    }
    return {
        repoRoot: resolve(repoRoot),
        runner: "plexer",
        targets,
        all,
        barePlexerTest: !all && !narrow && targets.length === 0,
        narrow,
    };
}

function normalizePyTarget(raw, execDir, repoRoot, isUnittest) {
    const nodeIdx = raw.indexOf("::");
    const rawTarget = nodeIdx > 0 ? raw.slice(0, nodeIdx) : raw;
    const candidate =
        isUnittest && !rawTarget.includes("/") && !rawTarget.endsWith(".py")
            ? `${rawTarget.replace(/\./g, "/")}.py`
            : rawTarget;
    return { narrow: nodeIdx > 0, norm: normalizeTestTargetPath(candidate, execDir, repoRoot) };
}

function parsePytestLikeTokens(args, execDir, repoRoot, isUnittest = false) {
    const targets = [];
    let narrow = false;
    for (let i = 0; i < args.length; i++) {
        const t = args[i];
        if (t === "--") continue;
        const { flag, hasEq } = stripFlagName(t);
        if (flag === "-k" || (!isUnittest && t.startsWith("-k") && t.length > 2)) {
            narrow = true;
            if (flag === "-k" && !hasEq) i++;
            continue;
        }
        if (PYTEST_VALUE_FLAGS.has(flag)) {
            if (!hasEq) i++;
            continue;
        }
        if (isUnittest && t === "discover") {
            return { repoRoot: resolve(repoRoot), runner: "unittest", targets: [], all: !narrow, narrow };
        }
        if (t.startsWith("-")) continue;
        const res = normalizePyTarget(t, execDir, repoRoot, isUnittest);
        narrow ||= res.narrow;
        if (res.norm) targets.push(res.norm);
    }
    return {
        repoRoot: resolve(repoRoot),
        runner: isUnittest ? "unittest" : "pytest",
        targets,
        all: !narrow && targets.length === 0,
        narrow,
    };
}

function parseJsOrNodeTestTokens(runner, args, execDir, repoRoot) {
    const targets = [];
    let narrow = false;
    const valFlags = runner === "node" ? NODE_TEST_VALUE_FLAGS : JS_TEST_VALUE_FLAGS;
    const narrowFlags =
        runner === "node" ? new Set(["--test-name-pattern", "--test-skip-pattern"]) : JS_TEST_NARROW_FLAGS;
    let start = 0;
    if (runner === "vitest" && args[0] === "run") start = 1;
    for (let i = start; i < args.length; i++) {
        const t = args[i];
        if (t === "--") continue;
        const { flag, hasEq } = stripFlagName(t);
        if (narrowFlags.has(flag)) {
            narrow = true;
            if (!hasEq && flag !== "--exact") i++;
        } else if (valFlags.has(flag)) {
            if (!hasEq) i++;
        } else if (!t.startsWith("-")) {
            const norm = normalizeTestTargetPath(t, execDir, repoRoot);
            if (norm) targets.push(norm);
        }
    }
    return { repoRoot: resolve(repoRoot), runner, targets, all: !narrow && targets.length === 0, narrow };
}

function pushGoPkgTarget(tok, execDir, repoRoot, targets) {
    if (tok === "./..." || tok === "...") return true;
    const clean = tok.endsWith("/...") ? tok.slice(0, -4) : tok;
    const norm = normalizeTestTargetPath(clean, execDir, repoRoot);
    if (norm) targets.push(norm);
    return false;
}

function parseGoTestTokens(args, execDir, repoRoot) {
    const targets = [];
    let all = false;
    let narrow = false;
    for (let i = 0; i < args.length; i++) {
        const t = args[i];
        const { flag, hasEq } = stripFlagName(t);
        if (flag === "-run" || flag === "--run") {
            narrow = true;
            if (!hasEq) i++;
        } else if (GO_TEST_VALUE_FLAGS.has(flag)) {
            if (!hasEq) i++;
        } else if (!t.startsWith("-")) {
            all ||= pushGoPkgTarget(t, execDir, repoRoot, targets);
        }
    }
    if (!all && !targets.length) {
        const cur = normalizeTestTargetPath(".", execDir, repoRoot);
        if (cur) targets.push(cur);
    }
    return { repoRoot: resolve(repoRoot), runner: "go", targets, all: all && !narrow, narrow };
}

function hasCargoPostDashNarrow(args) {
    for (let i = 0; i < args.length; i++) {
        const t = args[i];
        const { flag, hasEq } = stripFlagName(t);
        if (flag === "--exact") return true;
        if (CARGO_POST_DD_VALUE_FLAGS.has(flag)) {
            if (!hasEq) i++;
        } else if (!t.startsWith("-")) {
            return true;
        }
    }
    return false;
}

function readCargoFlagValue(tok, nextTok, hasEq) {
    return hasEq ? tok.slice(tok.indexOf("=") + 1) : nextTok;
}

function consumeCargoHeadToken(head, idx, state) {
    const t = head[idx];
    const { flag, hasEq } = stripFlagName(t);
    const step = hasEq ? 0 : 1;
    if (flag === "-p" || flag === "--package") {
        const val = readCargoFlagValue(t, head[idx + 1], hasEq);
        if (val) state.cargoPkgs.push(val);
        return idx + step;
    }
    if (flag === "--test" || flag === "--bin") {
        const val = readCargoFlagValue(t, head[idx + 1], hasEq);
        if (val) state.cargoTargets.push(val);
        return idx + step;
    }
    if (flag === "--workspace" || flag === "--all") state.all = true;
    else if (flag === "--exact" || !t.startsWith("-")) state.narrow = true;
    else if (CARGO_TEST_VALUE_FLAGS.has(flag)) return idx + step;
    return idx;
}

function parseCargoTestTokens(args, _execDir, repoRoot) {
    const dd = args.indexOf("--");
    const head = dd >= 0 ? args.slice(0, dd) : args;
    const state = {
        cargoPkgs: [],
        cargoTargets: [],
        all: false,
        narrow: dd >= 0 && hasCargoPostDashNarrow(args.slice(dd + 1)),
    };
    for (let i = 0; i < head.length; i++) i = consumeCargoHeadToken(head, i, state);
    return {
        repoRoot: resolve(repoRoot),
        runner: "cargo",
        targets: [],
        cargoPkgs: state.cargoPkgs,
        cargoTargets: state.cargoTargets,
        all: (state.all || (state.cargoPkgs.length === 0 && state.cargoTargets.length === 0)) && !state.narrow,
        narrow: state.narrow,
    };
}

function parseNpmLikeTestTokens(rest, repoRoot) {
    const isNpmTest = rest[1] === "test" || (rest[1] === "run" && rest[2] === "test");
    if (!isNpmTest) return null;
    const dd = rest.indexOf("--");
    const tail = dd >= 0 ? rest.slice(dd + 1) : [];
    const narrow = tail.some((a) => PLEXER_TEST_NARROW_FLAGS.has(stripFlagName(a).flag));
    return { repoRoot: resolve(repoRoot), runner: "npm", targets: [], all: !narrow, narrow };
}

function dispatchRunnerByHead(head, rest, segDir, repoRoot) {
    if (head === "plexer" && rest[1] === "test") return parsePlexerTestTokens(rest.slice(2), segDir, repoRoot);
    if (head === "pytest" || head === "pytest.exe") return parsePytestLikeTokens(rest.slice(1), segDir, repoRoot);
    if (head === "vitest" || head === "jest") return parseJsOrNodeTestTokens(head, rest.slice(1), segDir, repoRoot);
    if (head === "bun" && rest[1] === "test") return parseJsOrNodeTestTokens("bun", rest.slice(2), segDir, repoRoot);
    if (head === "go" && rest[1] === "test") return parseGoTestTokens(rest.slice(2), segDir, repoRoot);
    if (head === "cargo" && rest[1] === "test") return parseCargoTestTokens(rest.slice(2), segDir, repoRoot);
    if (head === "npm" || head === "pnpm" || head === "yarn") return parseNpmLikeTestTokens(rest, repoRoot);
    return null;
}

function parseTestRunSegment(seg, execDir, repoRoot) {
    const toks = tokenizeShellSegment(unwrapExecCommandForCheck(seg));
    if (!toks?.length) return null;
    const { execDir: segDir, rest } = unwrapRunnerTokens(toks, execDir);
    if (!rest.length) return null;
    const head = basename(rest[0]).toLowerCase();
    const direct = dispatchRunnerByHead(head, rest, segDir, repoRoot);
    if (direct) return direct;
    if ((head === "python" || head === "python3") && rest[1] === "-m") {
        if (rest[2] === "pytest") return parsePytestLikeTokens(rest.slice(3), segDir, repoRoot, false);
        if (rest[2] === "unittest") return parsePytestLikeTokens(rest.slice(3), segDir, repoRoot, true);
    }
    if (head === "node" || head === "node.exe") {
        if (/plexer\.js$/i.test(rest[1] ?? "") && rest[2] === "test") {
            return parsePlexerTestTokens(rest.slice(3), segDir, repoRoot);
        }
        if (rest.includes("--test")) {
            return parseJsOrNodeTestTokens(
                "node",
                rest.slice(1).filter((a) => a !== "--test"),
                segDir,
                repoRoot,
            );
        }
    }
    return null;
}

function parseExecutedTestRuns(cmd, repoRoot, execCwd = null) {
    if (!cmd || !repoRoot) return [];
    const segs =
        splitSafeChainedCommands(cmd) ??
        String(cmd)
            .split(/\s*(?:&&|;|\n)\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
    let curDir = execCwd ? resolve(execCwd) : resolve(repoRoot);
    const runs = [];
    for (const seg of segs) {
        const toks = tokenizeShellSegment(seg);
        if (toks?.[0] === "cd" && toks.length === 2) {
            curDir = resolveSafeCdTarget(curDir, toks[1]) ?? curDir;
            continue;
        }
        const parsed = parseTestRunSegment(seg, curDir, repoRoot);
        if (parsed) runs.push(parsed);
    }
    return runs;
}

function computeEffectiveReadEndLine(absTarget, startLine, maxReqEnd = Infinity, repoRoot = null) {
    const reqCap =
        Number.isFinite(maxReqEnd) && maxReqEnd >= startLine
            ? Math.min(maxReqEnd, startLine + AGY_READ_MAX_LINES - 1)
            : startLine + AGY_READ_MAX_LINES - 1;
    let fd = null;
    try {
        let openPath = absTarget;
        if (repoRoot) {
            const absRepo = resolve(repoRoot),
                realRepo = tryRealpath(absRepo);
            const rel = normalizeRelFile(relative(absRepo, resolve(absTarget)));
            const safe =
                realRepo && !isOutsideRelativePath(rel)
                    ? resolveSafeRepoFile(absRepo, realRepo, rel, { maxBytes: 0 })
                    : null;
            if (!safe) return reqCap;
            openPath = safe.realFile;
        } else if (isSensitivePath(absTarget)) {
            return reqCap;
        }
        const st = openPath && existsSync(openPath) ? statSync(openPath) : null;
        if (!st?.isFile() || !st.size) return reqCap;
        fd = openSync(openPath, "r");
        let byteStart = 0;
        if (startLine > 1) {
            const scanBuf = Buffer.allocUnsafe(65536),
                limit = Math.min(st.size, 8 * 1024 * 1024);
            let pos = 0,
                line = 1;
            byteStart = null;
            while (pos < limit && byteStart === null) {
                const n = readSync(fd, scanBuf, 0, Math.min(65536, limit - pos), pos);
                if (n <= 0) break;
                for (let i = 0; i < n; i++)
                    if (scanBuf[i] === 10 && ++line >= startLine) {
                        byteStart = pos + i + 1;
                        break;
                    }
                pos += n;
            }
            if (byteStart === null || byteStart >= st.size) return startLine;
        }
        const toRead = Math.min(AGY_READ_MAX_BYTES + 4096, st.size - byteStart),
            buf = Buffer.allocUnsafe(toRead);
        let total = 0;
        while (total < toRead) {
            const n = readSync(fd, buf, total, toRead - total, byteStart + total);
            if (n <= 0) break;
            total += n;
        }
        if (!total) return startLine;
        const lines = buf
            .subarray(0, total)
            .toString("utf8")
            .split(/\r\n|\n/);
        if (lines.length > 1 && lines[lines.length - 1] === "" && byteStart + total >= st.size) lines.pop();
        return computeBoundedLinesEndLine(lines, startLine, reqCap, true);
    } catch {
        return reqCap;
    } finally {
        if (fd !== null) tryCloseSync(fd);
    }
}

const toolResult = (input) =>
    input?.toolCall?.output ?? input?.tool_response ?? input?.toolOutput ?? input?.output ?? input?.result;

function extractToolOutputText(input) {
    const r = toolResult(input);
    if (typeof r === "string") return r;
    return (
        [r?.text, r?.content, r?.output, r?.output?.text, r?.stdout].find(
            (value) => typeof value === "string" && value,
        ) ?? ""
    );
}

export function checkExitCode(input, parseShellOutput = true) {
    const result = toolResult(input);
    const code =
        input?.toolCall?.exitCode ??
        input?.toolCall?.exit_code ??
        result?.exitCode ??
        result?.exit_code ??
        result?.output?.exitCode ??
        result?.output?.exit_code ??
        input?.exitCode ??
        input?.exit_code;
    const status =
        code ??
        (parseShellOutput
            ? /^[ \t]*(?:Process|Command) (?:exited with code (-?\d+)\.?[ \t]*$|running with session ID\b)/im.exec(
                  extractToolOutputText(input),
              )?.[1]
            : null);
    if (
        hasToolErrorPayload(input) ||
        hasToolErrorPayload(input?.toolCall) ||
        hasToolErrorPayload(result) ||
        hasToolErrorPayload(result?.output)
    ) {
        return Number.isSafeInteger(Number(status)) && Number(status) !== 0 ? Number(status) : 1;
    }
    return status ?? null;
}

export function isPlanToolCall(toolName, toolInput, input, targetPath = "") {
    if (PLAN_EXIT_TOOL_RE.test(toolName)) return true;
    if (
        !/^(?:write_file|edit_file|write_to_file|replace_file_content)$/i.test(toolName) ||
        !targetPath ||
        basename(targetPath).toLowerCase() !== "implementation_plan.md"
    )
        return false;
    if (toolInput?.ArtifactMetadata?.RequestFeedback === false) return false;
    if (toolInput?.ArtifactMetadata?.RequestFeedback === true) return true;
    const artDir = input?.artifactDirectoryPath ?? "";
    if (!artDir || !targetPath.toLowerCase().endsWith(".md")) return false;
    const rel = relative(resolve(artDir), resolve(targetPath));
    return !isOutsideRelativePath(rel);
}

function readBoundedPlan(p, allowedRoot = null) {
    if (!p || !existsSync(p)) return "";
    try {
        if (allowedRoot && !isWithinRoot(p, allowedRoot, { allowEqual: false })) return "";
        const st = statSync(p);
        if (!st.isFile() || st.size > 65536) return "";
        return readFileSync(p, "utf8");
    } catch {
        return "";
    }
}

/** The plan that a call hands over when it leaves plan mode. */
function exitedPlanText(toolInput, input, artDir) {
    const direct =
        toolInput?.plan ??
        toolInput?.Plan ??
        toolInput?.planContent ??
        toolInput?.Instructions ??
        toolInput?.ImplementationPlan ??
        toolInput?.summary ??
        toolInput?.Summary ??
        input?.toolCall?.output ??
        input?.tool_response;
    if (typeof direct === "string" && direct.trim()) return direct;
    return artDir ? readBoundedPlan(join(artDir, "implementation_plan.md"), artDir).trim() : "";
}

/** The plan that a call wrote to a file. The file can hold more than the call. */
function writtenPlanText(toolInput, targetPath, artDir) {
    const inline =
        toolInput?.CodeContent ??
        toolInput?.Content ??
        toolInput?.content ??
        toolInput?.ReplacementContent ??
        toolInput?.new_string ??
        "";
    const disk = readBoundedPlan(targetPath, artDir);
    return disk && disk.length >= String(inline).length ? disk : String(inline || disk);
}

function addPlanTargets(agyState, files) {
    if (files?.length) agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...files])];
}

export function stagePlanHandoff({ workspaceDirs, toolName, toolInput, input, targetPath, agyState, opts = {} }) {
    if (!isPlanToolCall(toolName, toolInput, input, targetPath)) return null;
    const isExit = PLAN_EXIT_TOOL_RE.test(toolName);
    const artDir = (typeof input?.artifactDirectoryPath === "string" && input.artifactDirectoryPath.trim()) || null;
    const planText = isExit ? exitedPlanText(toolInput, input, artDir) : writtenPlanText(toolInput, targetPath, artDir);
    if (!planText) return null;
    if (isExit) {
        const m = String(input?.modelName ?? input?.model ?? "").trim();
        Object.assign(agyState, {
            isOrchestratorModel: true,
            orchestratorPhase: "execute",
            editedInPrompt: false,
            pendingPlanAwaitApproval: false,
            pendingBlastRadius: null,
            ...(m ? { plannerModel: m } : {}),
        });
    }
    const planRefs = new Set();
    const planTargetFiles = resolvePlanTargetFiles(workspaceDirs, planText, { ...opts, planRefs });
    const pendingPlanRefs = [...planRefs];
    const planHash = createHash("sha256")
        .update(`${planText.trim()}\n---\n${[...planTargetFiles].sort().join(",")}`)
        .digest("hex")
        .slice(0, 16);
    if (agyState.pendingPlanHash === planHash || agyState.lastEmittedPlanHash === planHash) {
        return {
            text: agyState.pendingPlanHandoff ?? null,
            spans: agyState.pendingPlanSpans ?? [],
            targetFiles: planTargetFiles,
            skippedDuplicate: true,
        };
    }
    if (isExit && opts.deferHandoffBuild) {
        Object.assign(agyState, {
            pendingPlanHandoff: null,
            pendingPlanSpans: [],
            pendingPlanText: pendingPlanRefs.map((ref) => "`" + ref + "`").join(" "),
            pendingPlanRefs,
            pendingPlanHash: planHash,
            pendingPlanWorkspaceDirs: [...workspaceDirs],
            pendingPlanAwaitApproval: false,
        });
        addPlanTargets(agyState, planTargetFiles);
        return { text: null, spans: [], targetFiles: planTargetFiles, deferred: true };
    }
    const budgetTier = resolveBudgetTier(input, {
        qualityProfile: resolveHookMiddlewareCfg(workspaceDirs[0] || null, opts).qualityProfile,
    });
    const handoff = buildPlanExecutionHandoff(workspaceDirs, planText, agyState, {
        getGraph: opts.getGraph,
        budgetTier,
        includeExecuteDirective: isExit,
    });
    if (!handoff?.text) return null;
    Object.assign(agyState, {
        pendingPlanHandoff: handoff.text,
        pendingPlanSpans: handoff.spans ?? [],
        pendingPlanHash: planHash,
        pendingPlanText: null,
        pendingPlanRefs,
        pendingPlanWorkspaceDirs: [...workspaceDirs],
        pendingPlanAwaitApproval: !isExit,
    });
    addPlanTargets(agyState, handoff.targetFiles);
    return handoff;
}

export function recordReadPostTool({
    agyState,
    workspaceDirs,
    repoRoot,
    targetPath,
    toolArgs,
    input = null,
    hostKind = null,
    opts = {},
}) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot) || !existsSync(contextDirFor(repoRoot)))
        return null;
    const loc = resolveRepoRel(repoRoot, targetPath);
    if (!loc) return null;
    const key = `${labelPrefixForRepo(workspaceDirs, repoRoot)}${loc.rel}`;
    const exitCode = checkExitCode(input, false);
    if (exitCode != null && Number.isSafeInteger(Number(exitCode)) && Number(exitCode) !== 0) {
        clearReadWarnings(agyState, key);
        // The requested span may have been widened before the tool failed.
        for (const field of ["seenSpans", "seenMtimes", "seenVersions", "fileSliceCounts", "lastFileReadEnd"]) {
            delete agyState[field]?.[key];
        }
        if (agyState.lastReadRelFile === loc.rel) agyState.lastReadRelFile = null;
        return null;
    }
    const outText = extractToolOutputText(input);
    const rm =
        outText &&
        (/\bShowing lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(outText) ||
            /\bPartial read\s*\(\s*lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(outText));
    const outputRange =
        rm && Number(rm[1]) >= 1 && Number(rm[2]) >= Number(rm[1])
            ? { start: Number(rm[1]), end: Number(rm[2]) }
            : null;
    if ((toolArgs?.ByteOffset ?? "") !== "" && !outputRange) return null;
    let parsedStart = Number(toolArgs?.StartLine ?? toolArgs?.start_line ?? 1);
    if ((toolArgs?.StartLine ?? toolArgs?.start_line ?? "") === "" && (toolArgs?.offset ?? "") !== "") {
        const off = Number(toolArgs.offset);
        parsedStart =
            (hostKind === "gemini" || off === 0) && Number.isFinite(off) && off >= 0 ? Math.floor(off) + 1 : off;
    }
    const st = tryStatSync(loc.absPath);
    if (!st?.isFile()) return null;
    const startLine = outputRange ? outputRange.start : Math.max(1, Number(parsedStart) || 1);
    const limit = Number(toolArgs?.limit ?? 0);
    const explicitEnd = Number(toolArgs?.EndLine ?? toolArgs?.end_line ?? (limit > 0 ? startLine + limit - 1 : 0));
    let endLine;
    if (outputRange && st.size <= AGY_READ_MAX_BYTES) {
        endLine = Math.min(outputRange.end, startLine + AGY_READ_MAX_LINES - 1);
    } else {
        endLine = computeEffectiveReadEndLine(
            loc.absPath,
            startLine,
            Number.isFinite(explicitEnd) && explicitEnd >= startLine ? explicitEnd : Infinity,
            repoRoot,
        );
        if (outputRange) endLine = Math.min(endLine, outputRange.end);
    }
    if (endLine < startLine) return null;

    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === "object" ? agyState.seenSpans : {};
    invalidateSpanIfModified(agyState, key, st);
    mergeSpan(agyState.seenSpans, key, startLine, endLine);
    stampSeenMtime(agyState, key, st);
    agyState.lastTouchedPath = loc.absPath;
    agyState.lastReadRelFile = loc.rel;
    return loc.rel;
}

function unwrapExecCommandForCheck(rawCmd) {
    const cmd = String(rawCmd || "").trim();
    const b64m = cmd && /\bplexer(?:\.js)?['"]?\s+exec\b[^]*?--b64\s+['"]?([A-Za-z0-9+/=_-]+)['"]?/.exec(cmd);
    if (b64m?.[1]) {
        try {
            const decoded = Buffer.from(b64m[1], "base64").toString("utf8").trim();
            if (decoded) return decoded;
        } catch {
            /* ignore */
        }
    }
    return (cmd && /\bplexer(?:\.js)?['"]?\s+exec\b[^\n]*?\s--\s+(.+)$/.exec(cmd)?.[1]?.trim()) || cmd;
}

export const hasToolErrorPayload = (i) =>
    Boolean(
        i?.is_error ||
            i?.isError === true ||
            (typeof i?.error === "string" && i.error.trim()) ||
            (i?.error && typeof i.error === "object") ||
            i?.tool_response?.is_error ||
            i?.tool_response?.isError === true,
    );

export function extractNormalizedShellCmd(toolArgs) {
    const raw = toolArgs?.CommandLine ?? toolArgs?.command ?? toolArgs?.cmd ?? "";
    return Array.isArray(raw)
        ? raw.length === 3 && /^-[a-z]*c$/i.test(String(raw[1] ?? ""))
            ? String(raw[2] ?? "")
            : raw.join(" ")
        : unquoteArg(raw);
}

/** What a command did: `shellEdit` is what `changesOfCommand` found. */
export function inspectShellEffects(cmd, repoRoot, opts, shellEdit = null) {
    if (!cmd) return null;
    const isGitMut = GIT_MUTATION_RE.test(cmd);
    const shellRead = !isGitMut && !shellEdit ? detectShellSourceRead(cmd, repoRoot, opts.execCwd ?? repoRoot) : null;
    const inner = unwrapExecCommandForCheck(cmd);
    const extraTestRunners = resolveHookMiddlewareCfg(repoRoot, opts).extraTestRunners;
    const runnerOpts = {
        repoRoot,
        ...(Array.isArray(extraTestRunners) && extraTestRunners.length > 0 ? { extraTestRunners } : {}),
        ...(opts?.envFlags?.middlewareEnv ? { env: { ...process.env, ...opts.envFlags.middlewareEnv } } : {}),
    };
    const check = inner && (isTestRunnerCommand(inner, runnerOpts) || isLintOrBuildCommand(inner)) ? inner : null;
    const testRuns = parseExecutedTestRuns(cmd, repoRoot, opts.execCwd ?? repoRoot);
    const isRawNonPlexer = !RAW_PLEXER_CMD_RE.test(cmd);
    const gitSub = isRawNonPlexer ? detectGitSubcommand(cmd) : null;
    const rawTruncEligible =
        isRawNonPlexer && (shouldAutoCompressCommand(cmd, runnerOpts) || (gitSub ? NOISY_GIT_SUBS.has(gitSub) : false));
    return isGitMut || shellEdit || shellRead || check || testRuns.length || rawTruncEligible
        ? { isGitMut, shellEdit, shellRead, check, testRuns, rawTruncEligible }
        : null;
}

function applyGitMutationReset(agyState, repoRoot, prefix, cmd, opts, invFiles) {
    let execDir = opts?.execCwd ? resolve(opts.execCwd) : resolve(repoRoot);
    const segs = splitSafeChainedCommands(cmd) ?? [];
    let gitSeg = cmd;
    if (segs.length >= 2) {
        const firstToks = tokenizeShellSegment(segs[0]);
        if (firstToks?.[0] === "cd" && firstToks.length === 2) {
            execDir = resolveSafeCdTarget(execDir, firstToks[1]) ?? execDir;
            gitSeg = segs[segs.length - 1];
        }
    }
    const toks = tokenizeShellSegment(gitSeg) ?? [],
        dd = toks.indexOf("--");
    const pathArgs = dd >= 0 ? toks.slice(dd + 1) : [];
    const rels = pathArgs.map((arg) => resolveRepoRel(repoRoot, resolve(execDir, arg))?.rel);
    if (
        rels.length &&
        /\bgit\s+(?:checkout|restore)\b/.test(gitSeg) &&
        rels.every((rel) => rel && tryStatSync(resolve(repoRoot, rel))?.isFile())
    ) {
        invFiles(rels.flatMap((rel) => (prefix ? [rel, `${prefix}${rel}`] : [rel])));
        return;
    }
    Object.assign(agyState, {
        seenSpans: {},
        seenMtimes: {},
        seenVersions: {},
        turn0SeenKeys: [],
        emittedImpactKeys: [],
        emittedBlastFiles: [],
        seenSearchKeys: [],
        fileSliceCounts: {},
        lastFileReadEnd: {},
        editedFilesInPrompt: [],
        editedFileSeqInPrompt: {},
    });
}

function recordShellReadCoverage(agyState, repoRoot, prefix, shellRead, input, exitCode) {
    if (!shellRead?.spans?.length || !agyState || hasToolErrorPayload(input) || Number(exitCode ?? 0) !== 0) return;
    const readRoot = shellRead.repoRoot || repoRoot;
    for (const sp of shellRead.spans) {
        if (!sp?.rel) continue;
        recordConfirmedCoverage(agyState, readRoot, prefix ? `${prefix}${sp.rel}` : sp.rel, sp.rel, sp.start, sp.end);
    }
}

function evaluateRawTruncNudge(agyState, rawTruncEligible, input) {
    if (!rawTruncEligible || !agyState || agyState.rawTruncNudgeSent) return null;
    const outText = extractShellOutputText(input);
    if (!outText) return null;
    if (Buffer.byteLength(outText, "utf8") < RAW_TRUNC_MIN_BYTES && !RAW_TRUNC_OUTPUT_RE.test(outText)) return null;
    agyState.rawTruncNudgeSent = true;
    return RAW_TRUNC_NUDGE;
}

export function applyShellPostToolEffects({ agyState, repoRoot, prefix = "", cmd, input, opts, effects }) {
    if (!effects) return null;
    const { isGitMut, shellEdit, shellRead, check, testRuns, rawTruncEligible } = effects;
    const invFiles = (rels) => {
        for (const r of rels) {
            invalidateEditedSpans(agyState.seenSpans, r, 1);
            clearTurn0SeenKey(agyState, r);
            delete agyState.seenMtimes?.[r];
            delete agyState.seenVersions?.[r];
        }
    };
    let msg = null;
    if (isGitMut) applyGitMutationReset(agyState, repoRoot, prefix, cmd, opts, invFiles);
    if (isGitMut || shellEdit) {
        markEditMutationOnState(agyState);
        notifyFileEditedAsync(opts.onFileEdited, repoRoot);
    }
    if (shellEdit) {
        const { changed, gone } = shellEdit;
        invFiles([...changed, ...gone].flatMap((rel) => (prefix ? [rel, `${prefix}${rel}`] : [rel])));
        msg = adviseOnCommand(repoRoot, shellEdit, agyState, { ...opts, prefix });
    }
    const exitCode = checkExitCode(input);
    recordShellReadCoverage(agyState, repoRoot, prefix, shellRead, input, exitCode);
    if (check) recordWorkingSetCheck(agyState, check, exitCode);
    if (testRuns?.length && agyState && !hasToolErrorPayload(input) && Number(exitCode ?? 0) !== 127) {
        const prev = Array.isArray(agyState.testedInPrompt) ? agyState.testedInPrompt : [];
        const editSeq = Number(agyState.editSeq) || 0;
        agyState.testedInPrompt = [...prev, ...testRuns.map((run) => ({ ...run, exitCode, editSeq }))].slice(-32);
    }
    const truncNudge = evaluateRawTruncNudge(agyState, rawTruncEligible, input);
    return [msg, truncNudge].filter(Boolean).join("\n") || null;
}
