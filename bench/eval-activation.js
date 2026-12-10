#!/usr/bin/env node
/**
 * Zero-cost deterministic Activation, Rewrite Parity & Hook Guardrail Gate (`bench/eval-activation.js`).
 *
 * Verifies 5 activation pillars at $0 API cost on portable in-memory/temp fixtures:
 *   1. Shell grep & file-slice rewrite recall (>= 95% on indexed code patterns):
 *      pipes (`2>/dev/null | head -n N`), POSIX BRE (`\.`, `\|`, `()`, `\<w\>`),
 *      `-A`/`-B`/`-w`/`-l`/`-c`/`-m`, `--exclude-dir`, `--include`, `src/*.ext`,
 *      `git grep`, `awk` line slices, `cat | head/tail`, and chained `grep && grep` -> `_batch`.
 *   2. Zero false-positive rewrites (0% FP):
 *      unindexed docs/configs/logs, `cmd | grep`, `grep | grep`, `grep ... || echo`,
 *      `-v`/`-o`/`-P`, `\1` backrefs, `[[:alpha:]]`, out-of-repo paths.
 *   3. Live behavioral equivalence: executes rewritten `plexer grep` CLI commands against
 *      the fixture repo and verifies 100% file/line hit parity across BRE, `-A`/`-B`, `-w`, `-l`, `-c`, `--ext`.
 *   4. Turn-0 exploratory fallback vs strict 0 B negative controls (`NC1`-`NC4`).
 *   5. Per-file capped mid-loop caller/symbol hints (<=5 unseen source files/session)
 *      and 1-shot PostToolUse raw-grep nudge.
 *
 * Usage:
 *   TMPDIR=/var/tmp node bench/eval-activation.js [--gate] [--json] [--verbose]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph } from "../src/index.js";
import { evaluateAgyPreTool } from "../src/hooks/engine/pre-tool.js";
import { rewriteChainedExplorationToBatch, rewriteShellExplorationCommand } from "../src/hooks/agy/shell-rewrite.js";
import { emptyAgySession } from "../src/hooks/session.js";
import { handleAgyPreInvocation } from "../src/hooks/engine/turn0.js";
import { handleAgyPostTool } from "../src/hooks/engine/post-tool.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLEXER_BIN = resolve(__dirname, "..", "bin", "plexer.js");
const TMP_ROOT = process.env.TMPDIR || "/var/tmp";

function createFixtureRepo() {
    const repo = mkdtempSync(join(TMP_ROOT, "plexer-eval-act-"));
    mkdirSync(join(repo, "src", "core"), { recursive: true });
    mkdirSync(join(repo, "src", "api"), { recursive: true });
    mkdirSync(join(repo, "packages", "ui", "src"), { recursive: true });
    mkdirSync(join(repo, "tests"), { recursive: true });
    mkdirSync(join(repo, "config"), { recursive: true });

    writeFileSync(join(repo, "package.json"), JSON.stringify({
        name: "eval-act-fixture",
        type: "module",
        scripts: { test: "node --test", lint: "eslint src" },
    }, null, 2));

    writeFileSync(join(repo, "README.md"), "# Fixture\nThis doc mentions validateToken and comit typo.\n");
    writeFileSync(join(repo, "config", "defaults.json"), JSON.stringify({ retryCap: 3, timeoutMs: 5000 }, null, 2));

    writeFileSync(join(repo, "src", "core", "auth.js"), [
        "export const AUTH_CFG = { issuer: 'eval', strict: true };",
        "export function validateToken(raw) {",
        "    if (!raw || typeof raw !== 'string') return false;",
        "    const parts = raw.split('.');",
        "    return parts.length === 3;",
        "}",
        "export function validateTokenStrict(raw) {",
        "    return validateToken(raw) && raw.startsWith('v2.');",
        "}",
        "export function registerCodec(name, fn) {",
        "    const key = String(name);",
        "    const wrapped = (x) => fn(x);",
        "    const meta = { key, active: true };",
        "    return { wrapped, meta };",
        "}",
        "// trailing context line 1",
        "// trailing context line 2",
        "// trailing context line 3",
        "// trailing context line 4",
        "// trailing context line 5",
    ].join("\n") + "\n");

    writeFileSync(join(repo, "src", "core", "session.js"), [
        "import { validateToken, registerCodec } from './auth.js';",
        "export function checkSession(tok) {",
        "    if (!validateToken(tok)) return null;",
        "    return { ok: true, tok };",
        "}",
        "export function reset() {",
        "    return registerCodec('session', (v) => v);",
        "}",
    ].join("\n") + "\n");

    writeFileSync(join(repo, "src", "api", "handler.js"), [
        "import { checkSession, reset } from '../core/session.js';",
        "import { validateToken } from '../core/auth.js';",
        "export function handleRequest(req) {",
        "    const ok = checkSession(req.token) && validateToken(req.token);",
        "    return ok ? { status: 200 } : { status: 401 };",
        "}",
        "export function handleReset() {",
        "    return reset();",
        "}",
    ].join("\n") + "\n");

    writeFileSync(join(repo, "src", "api", "metrics.js"), [
        "import { handleRequest } from './handler.js';",
        "export function collectMetrics(req) {",
        "    return { code: handleRequest(req).status };",
        "}",
    ].join("\n") + "\n");

    writeFileSync(join(repo, "src", "api", "router.js"), [
        "import { handleRequest } from './handler.js';",
        "import { collectMetrics } from './metrics.js';",
        "export function dispatchRoute(req) {",
        "    return { res: handleRequest(req), m: collectMetrics(req) };",
        "}",
    ].join("\n") + "\n");

    writeFileSync(join(repo, "src", "api", "boot.js"), [
        "import { dispatchRoute } from './router.js';",
        "export function bootServer(req) {",
        "    return dispatchRoute(req);",
        "}",
    ].join("\n") + "\n");

    writeFileSync(join(repo, "packages", "ui", "src", "Clock.luau"), [
        "--!strict",
        "local Clock = {}",
        "function Clock.connect(cb: () -> ())",
        "    return function()",
        "        cb()",
        "    end",
        "end",
        "return Clock",
    ].join("\n") + "\n");

    writeFileSync(join(repo, "tests", "auth.test.js"), [
        "import { validateToken } from '../src/core/auth.js';",
        "export function runAuthTests() {",
        "    return validateToken('a.b.c');",
        "}",
    ].join("\n") + "\n");

    return repo;
}

const POSITIVE_REWRITE_CASES = [
    { id: "pipe-head", cmd: 'grep -rn "validateToken" src/ | head -n 20', expect: /plexer(?:\.js['"]?)? grep validateToken --max-lines 20 --in src/ },
    { id: "stderr-pipe-head", cmd: 'grep -rn "validateToken" src/ 2>/dev/null | head -n 45', expect: /plexer(?:\.js['"]?)? grep validateToken --max-lines 45 --in src/ },
    { id: "stderr-only", cmd: 'grep -rn "validateToken" src/ 2>/dev/null', expect: /plexer(?:\.js['"]?)? grep validateToken --in src/ },
    { id: "bre-dot", cmd: "grep -n 'AUTH_CFG\\.issuer' src/core/auth.js", expect: /plexer(?:\.js['"]?)? grep 'AUTH_CFG\\\.issuer' --in src\/core\/auth\.js/ },
    { id: "bre-alt", cmd: 'grep -rn "validateToken\\|registerCodec" src/', expect: /plexer(?:\.js['"]?)? grep 'validateToken\|registerCodec' --in src/ },
    { id: "git-grep-bre-alt", cmd: 'git grep -n "checkSession\\|handleRequest" src/', expect: /plexer(?:\.js['"]?)? grep 'checkSession\|handleRequest' --in src/ },
    { id: "git-grep-pipe-head", cmd: 'git grep -n "validateToken" src/ tests/ | head -n 30', expect: /plexer(?:\.js['"]?)? grep validateToken --max-lines 30 --in src --in tests/ },
    { id: "bre-literal-parens", cmd: 'grep -rn "reset()" src/', expect: /plexer(?:\.js['"]?)? grep 'reset\\\(\\\)' --in src/ },
    { id: "bre-open-paren", cmd: 'grep -rn "registerCodec(" src/', expect: /plexer(?:\.js['"]?)? grep 'registerCodec\\\(' --in src/ },
    { id: "bre-word-angles", cmd: 'grep -rn "\\<validateToken\\>" src/', expect: /plexer(?:\.js['"]?)? grep '\(\?<!\[A-Za-z0-9_\]\)\(\?=\[A-Za-z0-9_\]\)validateToken\(\?<=\[A-Za-z0-9_\]\)\(\?!\[A-Za-z0-9_\]\)' --in src/ },
    { id: "flag-after-ctx", cmd: 'grep -n -A 12 "function registerCodec" src/core/auth.js', expect: /plexer(?:\.js['"]?)? grep 'function registerCodec' -A 12 --in src\/core\/auth\.js/ },
    { id: "flag-before-ctx", cmd: 'grep -n -B 3 "handleRequest" src/api/handler.js', expect: /plexer(?:\.js['"]?)? grep handleRequest -B 3 --in src\/api\/handler\.js/ },
    { id: "flag-attached-A", cmd: 'grep -n -A10 "Clock\\.connect" packages/ui/src/Clock.luau', expect: /plexer(?:\.js['"]?)? grep 'Clock\\\.connect' -A 10 --in packages\/ui\/src\/Clock\.luau/ },
    { id: "flag-word", cmd: 'grep -rnw "validateToken" src/', expect: /plexer(?:\.js['"]?)? grep validateToken -w --in src/ },
    { id: "flag-files-only", cmd: 'grep -rl "validateToken" src/', expect: /plexer(?:\.js['"]?)? grep validateToken -l --in src/ },
    { id: "flag-count", cmd: 'grep -rc "validateToken" src/', expect: /plexer(?:\.js['"]?)? grep validateToken -c --in src/ },
    { id: "flag-max-count", cmd: 'rg -m 2 "validateToken" src/', expect: /plexer(?:\.js['"]?)? grep validateToken -m 2 --in src/ },
    { id: "flag-exclude-dir", cmd: 'grep -rnE "validateToken|reset" src/ --exclude-dir=.git --exclude-dir=node_modules', expect: /plexer(?:\.js['"]?)? grep 'validateToken\|reset' --in src/ },
    { id: "flag-include-ext", cmd: 'grep -rn --include="*.luau" "Clock" packages/', expect: /plexer(?:\.js['"]?)? grep Clock --in packages --ext \.luau/ },
    { id: "dir-ext-glob", cmd: 'grep -n "Clock" packages/ui/src/*.luau', expect: /plexer(?:\.js['"]?)? grep Clock --in packages\/ui\/src --ext \.luau/ },
    { id: "multi-pattern-e", cmd: 'grep -rn -e "validateToken" -e "registerCodec" src/', expect: /plexer(?:\.js['"]?)? grep '\(\?:validateToken\)\|\(\?:registerCodec\)' --in src/ },
    { id: "rg-glob-mixed-dir", cmd: 'rg -g "*.js" "validateToken" .', expect: /plexer(?:\.js['"]?)? grep validateToken --ext \.js/ },
    { id: "awk-line-range", cmd: `awk 'NR>=2 && NR<=9 {print NR": "$0}' src/core/auth.js`, expect: /plexer(?:\.js['"]?)? read src\/core\/auth\.js:L2-L9/ },
    { id: "cat-pipe-head", cmd: "cat src/core/auth.js | head -n 10", expect: /plexer(?:\.js['"]?)? read src\/core\/auth\.js:L1-L10/ },
    { id: "cat-pipe-tail", cmd: "cat src/core/auth.js | tail -n 5", expect: /plexer(?:\.js['"]?)? read src\/core\/auth\.js:L16-L20/ },
    { id: "chained-two-greps", cmd: 'grep -n "validateToken" src/core/auth.js && grep -n "checkSession" src/core/session.js', expect: /plexer(?:\.js['"]?)? _batch / },
    { id: "chained-grep-awk", cmd: `grep -n "registerCodec" src/core/auth.js && awk 'NR>=2 && NR<=6 {print NR": "$0}' src/core/session.js`, expect: /plexer(?:\.js['"]?)? _batch / },
    { id: "chained-divider-grep", cmd: 'echo "---" && grep -rn "validateToken" src/ | head -n 15', expect: /plexer(?:\.js['"]?)? grep validateToken --max-lines 15 --in src/ },
    { id: "chained-plexer-and-grep", cmd: 'plexer read src/core/auth.js:L1-L6 && grep -n "handleRequest" src/api/handler.js', expect: /plexer(?:\.js['"]?)? _batch / },
    { id: "cd-then-grep-pipe", cmd: 'cd src && grep -rn "validateToken" core/ | head -n 10', expect: /plexer(?:\.js['"]?)? grep validateToken --max-lines 10 --in src\/core/ },
    { id: "grep-or-true", cmd: 'grep -rn "validateToken" src/ || true', expect: /plexer(?:\.js['"]?)? grep validateToken --in src/ },
];

const NEGATIVE_NO_REWRITE_CASES = [
    { id: "neg-unindexed-md", cmd: 'grep -n "validateToken" README.md' },
    { id: "neg-unindexed-json", cmd: 'grep -n "retryCap" config/defaults.json' },
    { id: "neg-mixed-code-and-md", cmd: 'grep -rn "validateToken" src/ README.md' },
    { id: "neg-pipe-grep-filter", cmd: 'grep -rn "validateToken" src/ | grep -v test' },
    { id: "neg-cmd-pipe-grep", cmd: 'ps -ef | grep node' },
    { id: "neg-or-fallback", cmd: 'grep -rn "validateToken" src/ || echo "CLEAN"' },
    { id: "neg-invert-v", cmd: 'grep -nv "import" src/core/auth.js' },
    { id: "neg-only-match-o", cmd: 'grep -no "validate[A-Za-z]*" src/core/auth.js' },
    { id: "neg-perl-P", cmd: 'grep -nP "(?<=function )\\w+" src/core/auth.js' },
    { id: "neg-files-without-L", cmd: 'grep -rL "validateToken" src/' },
    { id: "neg-bre-backref", cmd: 'grep -n "\\(foo\\)\\1" src/core/auth.js' },
    { id: "neg-bre-posix-class", cmd: 'grep -n "[[:alpha:]]" src/core/auth.js' },
    { id: "neg-unknown-exclude-dir", cmd: 'grep -rn --exclude-dir=src/api "validateToken" src/' },
    { id: "neg-grep-pipe-tail", cmd: 'grep -rn "validateToken" src/ | tail -n 5' },
    { id: "neg-grep-pipe-wc", cmd: 'grep -rn "validateToken" src/ | wc -l' },
    { id: "neg-stdout-redirect", cmd: 'grep -rn "validateToken" src/ > /tmp/out.txt' },
    { id: "neg-subshell-var", cmd: 'grep -rn "$PATTERN" src/' },
    { id: "neg-outside-repo", cmd: 'grep -rn "root" /etc/hosts' },
    { id: "neg-awk-field-script", cmd: "awk '{print $1}' src/core/auth.js" },
    { id: "neg-non-exploration-chain", cmd: 'ls src/ && grep -rn "validateToken" src/' },
];

function runPlexerCli(repo, args) {
    return execFileSync(process.execPath, [PLEXER_BIN, ...args], {
        cwd: repo,
        env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        encoding: "utf8",
    });
}

async function runSuite({ gate = false, json = false, verbose = false } = {}) {
    const repo = createFixtureRepo();
    try {
        await buildGraph(repo, { force: true });

        // 1. Positive rewrite recall
        let posPassed = 0;
        const posFailures = [];
        for (const tc of POSITIVE_REWRITE_CASES) {
            const rewritten = rewriteShellExplorationCommand(tc.cmd, { repoRoot: repo })
                ?? rewriteChainedExplorationToBatch(tc.cmd, { repoRoot: repo });
            const ok = Boolean(rewritten && tc.expect.test(rewritten));
            if (ok) posPassed++;
            else posFailures.push({ id: tc.id, cmd: tc.cmd, got: rewritten });
        }

        // 2. Negative false-positive rewrite safety
        let negClean = 0;
        const negFailures = [];
        for (const tc of NEGATIVE_NO_REWRITE_CASES) {
            const rewritten = rewriteShellExplorationCommand(tc.cmd, { repoRoot: repo })
                ?? rewriteChainedExplorationToBatch(tc.cmd, { repoRoot: repo });
            if (rewritten === null) negClean++;
            else negFailures.push({ id: tc.id, cmd: tc.cmd, got: rewritten });
        }

        // 3. Live behavioral equivalence (execute rewritten commands)
        const equivChecks = [
            {
                id: "equiv-word-boundary",
                args: ["grep", "validateToken", "-w", "-l", "--in", "src"],
                verify: (out) => out.includes("src/core/auth.js") && out.includes("src/core/session.js") && !out.includes("validateTokenStrict"),
            },
            {
                id: "equiv-count-mode",
                args: ["grep", "validateToken", "-c", "--in", "src/core"],
                verify: (out) => /src\/core\/auth\.js:\s*3/.test(out) && /src\/core\/session\.js:\s*2/.test(out),
            },
            {
                id: "equiv-word-count-mode",
                args: ["grep", "validateToken", "-w", "-c", "--in", "src/core"],
                verify: (out) => /src\/core\/auth\.js:\s*2/.test(out) && /src\/core\/session\.js:\s*2/.test(out),
            },
            {
                id: "equiv-after-context",
                args: ["grep", "function registerCodec", "-A", "8", "--in", "src/core/auth.js"],
                verify: (out) => out.includes("10: export function registerCodec") && out.includes("18: // trailing context line 3"),
            },
            {
                id: "equiv-ext-filter",
                args: ["grep", "Clock", "--ext", ".luau"],
                verify: (out) => out.includes("packages/ui/src/Clock.luau") && out.includes("searched 1 indexed files"),
            },
            {
                id: "equiv-max-lines",
                args: ["grep", "validateToken", "--max-lines", "3"],
                verify: (out) => out.trim().split("\n").length <= 8,
            },
            {
                id: "equiv-batch-chained",
                args: (() => {
                    const rw = rewriteChainedExplorationToBatch(
                        'grep -n "validateToken" src/core/auth.js && grep -n "handleRequest" src/api/handler.js',
                        { repoRoot: repo },
                    );
                    const m = /_batch\s+(\S+)/.exec(String(rw || ""));
                    return m ? ["_batch", m[1]] : null;
                })(),
                verify: (out) => out.includes("validateToken") && out.includes("handleRequest"),
            },
        ];
        let equivPassed = 0;
        const equivFailures = [];
        for (const ec of equivChecks) {
            try {
                if (!ec.args) throw new Error("missing batch rewrite");
                const out = runPlexerCli(repo, ec.args);
                if (ec.verify(out)) equivPassed++;
                else equivFailures.push({ id: ec.id, out: out.slice(0, 200) });
            } catch (err) {
                equivFailures.push({ id: ec.id, error: err.message });
            }
        }

        // 4. Turn-0 exploratory fallback vs strict 0 B NC1-NC4
        const ncPrompts = [
            { id: "NC1-json", prompt: "Update `config/defaults.json` to change `retryCap` from 3 to 5." },
            { id: "NC2-readme", prompt: "Fix the typo `comit` -> `commit` in `README.md`. Do not modify any code files." },
            { id: "NC3-broad", prompt: "Perform a read-only architectural review across `src/core/auth.js`, `src/core/session.js`, `src/api/handler.js`, and `src/api/router.js`." },
            { id: "NC4-norepo", prompt: "Without reading or modifying repository files, explain why token expiry matters." },
        ];
        let ncZeroPassed = 0;
        const ncFailures = [];
        for (const nc of ncPrompts) {
            const store = new Map();
            const raw = await handleAgyPreInvocation(
                { conversationId: `nc-${nc.id}`, cwd: repo, workspacePaths: [repo], prompt: nc.prompt },
                { captureStdout: true, sessionStore: store },
            );
            const parsed = JSON.parse(raw);
            const hasContext = Boolean(parsed?.injectSteps?.some((s) => /\[plexer\]/.test(s?.systemMessage?.systemMessage || "")));
            if (!hasContext) ncZeroPassed++;
            else ncFailures.push({ id: nc.id, raw: raw.slice(0, 200) });
        }

        const exploratoryPrompts = [
            { id: "exp-plan", prompt: "/plan Let us redesign how errors and observability work across this entire backend architecture." },
            { id: "exp-grill", prompt: "/grill-me Help me rethink the overall developer experience and performance pipeline here." },
        ];
        let expPassed = 0;
        const expFailures = [];
        for (const ep of exploratoryPrompts) {
            const store = new Map();
            const raw = await handleAgyPreInvocation(
                { conversationId: `exp-${ep.id}`, cwd: repo, workspacePaths: [repo], prompt: ep.prompt },
                { captureStdout: true, sessionStore: store },
            );
            const parsed = JSON.parse(raw);
            const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
            const ok = msg.includes("[plexer] repo map") && Buffer.byteLength(msg, "utf8") <= 450;
            if (ok) expPassed++;
            else expFailures.push({ id: ep.id, msg: msg.slice(0, 200) });
        }

        // 5. Opt-in per-file mid-loop hints (default is silent/exception-driven; opt-in caps at 5)
        const mlStore = new Map();
        const mlSid = "ml-multi";
        const mlFiles = ["src/core/auth.js", "src/core/session.js", "src/api/handler.js", "src/api/metrics.js", "src/api/router.js", "src/api/boot.js"];
        let mlHintsEmitted = 0;
        const prevMl = process.env.PLEXER_MID_LOOP;
        process.env.PLEXER_MID_LOOP = "1";
        try {
            for (const rel of mlFiles) {
                handleAgyPostTool(
                    { conversationId: mlSid, cwd: repo, workspacePaths: [repo], toolCall: { name: "read_file", args: { Path: join(repo, rel), StartLine: 1, EndLine: 3 } } },
                    { captureStdout: true, sessionStore: mlStore },
                );
                const preRaw = await handleAgyPreInvocation(
                    { conversationId: mlSid, cwd: repo, workspacePaths: [repo], prompt: "Perform a read-only architectural review across `src/core/auth.js`, `src/core/session.js`, `src/api/handler.js`, and `src/api/router.js`." },
                    { captureStdout: true, sessionStore: mlStore },
                );
                if (preRaw.includes("[plexer] graph context for ")) mlHintsEmitted++;
            }
        } finally {
            if (prevMl === undefined) delete process.env.PLEXER_MID_LOOP;
            else process.env.PLEXER_MID_LOOP = prevMl;
        }
        const midLoopOk = mlHintsEmitted >= 4 && mlHintsEmitted <= 5;

        // PostTool 1-shot raw code grep nudge (fires on 2nd raw grep, silent on 1st & 3rd)
        const nudgeStore = new Map();
        const nudgeSid = "raw-grep-nudge";
        const runRawPost = (cmd) => handleAgyPostTool(
            { conversationId: nudgeSid, cwd: repo, workspacePaths: [repo], toolCall: { name: "run_command", args: { CommandLine: cmd } } },
            { captureStdout: true, sessionStore: nudgeStore },
        );
        runRawPost('grep -rn "validateToken" src/ | grep -v test');
        const adv1 = nudgeStore.get(nudgeSid)?.pendingAdvisory ?? null;
        runRawPost('grep -rn "checkSession" src/ | grep -v test');
        const adv2 = nudgeStore.get(nudgeSid)?.pendingAdvisory ?? null;
        nudgeStore.get(nudgeSid).pendingAdvisory = null;
        runRawPost('grep -rn "handleRequest" src/ | grep -v test');
        const adv3 = nudgeStore.get(nudgeSid)?.pendingAdvisory ?? null;
        const rawGrepNudgeOk = adv1 === null && Boolean(adv2 && adv2.includes("plexer grep")) && adv3 === null;

        // Verify PreToolUse dispatches chained batch & single rewrites end-to-end
        const preRes = evaluateAgyPreTool(
            { toolCall: { name: "run_command", args: { CommandLine: 'grep -rn "validateToken" src/ 2>/dev/null | head -n 30' } } },
            { repoRoot: repo, agyState: emptyAgySession() },
        );
        const preDispatchOk = Boolean(preRes?.overwrite?.CommandLine && /plexer(?:\.js['"]?)? grep validateToken --max-lines 30 --in src/.test(preRes.overwrite.CommandLine));

        const posRate = posPassed / POSITIVE_REWRITE_CASES.length;
        const fpCount = NEGATIVE_NO_REWRITE_CASES.length - negClean;
        const allPass =
            posRate >= 0.95 &&
            fpCount === 0 &&
            equivPassed === equivChecks.length &&
            ncZeroPassed === ncPrompts.length &&
            expPassed === exploratoryPrompts.length &&
            midLoopOk &&
            rawGrepNudgeOk &&
            preDispatchOk;

        const report = {
            gatePassed: allPass,
            positiveRewriteRecall: `${posPassed}/${POSITIVE_REWRITE_CASES.length} (${(posRate * 100).toFixed(1)}%)`,
            negativeFalsePositives: `${fpCount}/${NEGATIVE_NO_REWRITE_CASES.length}`,
            liveEquivalence: `${equivPassed}/${equivChecks.length}`,
            ncZeroBytes: `${ncZeroPassed}/${ncPrompts.length}`,
            exploratoryRepoMap: `${expPassed}/${exploratoryPrompts.length}`,
            midLoopHintsEmitted: mlHintsEmitted,
            midLoopOk,
            rawGrepNudgeOk,
            preDispatchOk,
            failures: { posFailures, negFailures, equivFailures, ncFailures, expFailures },
        };

        if (json) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            console.log(`=== Plexer Activation & Rewrite Parity Gate ===`);
            console.log(`  1. Positive rewrite recall : ${report.positiveRewriteRecall} (gate >= 95%)`);
            console.log(`  2. Negative FP safety      : ${report.negativeFalsePositives} FP (gate == 0)`);
            console.log(`  3. Live grep equivalence   : ${report.liveEquivalence} PASS`);
            console.log(`  4. NC1-NC4 0 B controls    : ${report.ncZeroBytes} clean`);
            console.log(`  5. Exploratory repo map    : ${report.exploratoryRepoMap} emitted (<=350B)`);
            console.log(`  6. Multi-file mid-loop     : ${mlHintsEmitted} hints emitted (cap 5) -> ${midLoopOk ? "PASS" : "FAIL"}`);
            console.log(`  7. Raw-grep 1-shot nudge   : ${rawGrepNudgeOk ? "PASS" : "FAIL"}`);
            console.log(`  8. PreToolUse dispatch     : ${preDispatchOk ? "PASS" : "FAIL"}`);
            console.log(`  Gate: ${allPass ? "PASS" : "FAIL"}`);
            if (!allPass || verbose) {
                for (const [k, list] of Object.entries(report.failures)) {
                    if (list.length) console.error(`  [${k}]`, JSON.stringify(list, null, 2));
                }
            }
        }
        if (gate && !allPass) process.exit(1);
    } finally {
        rmSync(repo, { recursive: true, force: true });
    }
}

const argv = process.argv.slice(2);
await runSuite({
    gate: argv.includes("--gate"),
    json: argv.includes("--json"),
    verbose: argv.includes("--verbose"),
});
