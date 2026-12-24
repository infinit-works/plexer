/**
 * "How does X reach Y" flow questions (`F1`-`F4`) for the Claude micro benchmark.
 *
 * Ground truth was traced by hand with plain text tools, before `plexer explore` existed. Prompts name
 * no target symbol, file, or directory. Each rubric group is one hop or fact, so the score is a fraction
 * and separates a complete answer from a plausible one. All four are SHA-256 locked: never tune on them.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FLOW_HOLDOUT_LOCK_PATH = join(dirname(fileURLToPath(import.meta.url)), "flow-holdout.lock.json");
const FLOW_PASS_RATIO = 0.8;
const ANSWER_RULES = "Name every function or method along the way with its file path and line numbers. Do not edit any files.";

export const FLOW_TASKS = [
    {
        id: "F1", split: "holdout", holdout: true, group: "flow", kind: "flow", repo: "agora-forum",
        prompt: `When someone posts a reply in this forum, how do the people watching that discussion end up with an in-app alert or an email? Trace it from the reply being saved to the final delivery, including who gets filtered out, any delay or batching, and how each person's delivery channel is chosen. ${ANSWER_RULES}`,
        goldFiles: ["src/threads/create.js", "src/threads/follow.js", "src/notifications.js"],
        goldSymbols: ["notifyFollowers", "pushToUids"],
        rubric: {
            minFileHits: 3,
            hops: [
                ["Topics.reply", "topics.reply"], ["notifyFollowers"], ["topics:read", "privileges.topics.filterUids"],
                ["notifications.create"], ["notifications.push"], ["1000", "1 second", "one second", "one-second", "1-second", "1s "],
                ["500"], ["pushToUids"], ["blocks.filterUids", "blocked"], ["getUidsBySettings", "notificationType_"],
                ["event:new_notification"], ["emailer.send"],
            ],
        },
    },
    {
        id: "F2", split: "holdout", holdout: true, group: "flow", kind: "flow", repo: "beacon-flags",
        prompt: `In this feature-flag server, follow a multi-variate flag evaluation call from the gRPC interceptor chain down to the SQL queries and back, assuming caching is turned on. Explain which steps are served from cache, how targeting rules are matched, and how one variant is picked for an entity. ${ANSWER_RULES}`,
        goldFiles: [
            "internal/server/middleware/grpc/middleware.go", "internal/server/evaluation/evaluation.go",
            "internal/server/evaluation/legacy_evaluator.go", "internal/store/memo/cache.go", "internal/store/sql/common/evaluation.go",
        ],
        goldSymbols: ["CacheUnaryInterceptor", "GetEvaluationRules"],
        rubric: {
            minFileHits: 4,
            hops: [
                ["CacheUnaryInterceptor"], ["Server).Variant", "Server.Variant", "`Variant`", "Variant("], ["GetFlag"],
                ["Evaluator.Evaluate", "Evaluator).Evaluate", "evaluator.Evaluate", "legacy_evaluator.go"],
                ["GetEvaluationRules"], ["memo/cache.go", "evaluationRulesCacheKeyFmt"], ["matchConstraints"],
                ["GetEvaluationDistributions"], ["crc32"], ["SearchInts", "binary search"], ["sql/common/evaluation.go"],
            ],
        },
    },
    {
        id: "F3", split: "holdout", holdout: true, group: "flow", kind: "flow", repo: "prism-bundler",
        prompt: `In this bundler's dev server, what happens between saving a source file and the browser either swapping the module in place or reloading the whole page? Trace both sides, server and browser, and explain exactly how it decides between the two outcomes. ${ANSWER_RULES}`,
        goldFiles: ["packages/prism/src/node/host/index.ts", "packages/prism/src/node/host/live_reload.ts", "packages/prism/src/client/client.ts", "packages/prism/src/shared/hmr.ts"],
        goldSymbols: ["handleHMRUpdate", "propagateNodeUpdates"],
        rubric: {
            minFileHits: 4,
            hops: [
                ["onFileChange"], ["onHMRUpdate"], ["handleHMRUpdate"], ["restartServerWithUrls", "restarting server", "server restart", "restarts the server"],
                ["hotUpdate", "handleHotUpdate"], ["propagateNodeUpdates"], ["cascadePatchInvalidation"],
                ["acceptsSelfPatch", "acceptedHmrDeps"], ["isNodeWithinCircularImports", "isWithinCircularImport"], ["full-reload"],
                ["handleMessage"], ["queueUpdate", "fetchUpdate"], ["pageReload", "location.reload"],
            ],
        },
    },
    {
        id: "F4", split: "holdout", holdout: true, group: "flow", kind: "flow", repo: "kestrel-nav",
        prompt: `In this keyboard-driven browser, how does a physical key press in normal mode turn into a command actually running? Trace it from the Qt event to the command's Python handler, including multi-key sequences, numeric counts, and what happens to an unfinished sequence. ${ANSWER_RULES}`,
        goldFiles: [
            "kestrelnav/keyinput/eventfilter.py", "kestrelnav/keyinput/modeman.py", "kestrelnav/keyinput/basekeyparser.py",
            "kestrelnav/keyinput/modeparsers.py", "kestrelnav/commands/runners.py", "kestrelnav/commands/command.py",
        ],
        goldSymbols: ["_handle_keypress", "CommandRunner"],
        rubric: {
            minFileHits: 5,
            hops: [
                ["eventFilter"], ["handle_event"], ["_handle_keypress"], ["NormalKeyParser"], ["BaseKeyParser"],
                ["BindingTrie", "_match_key"], ["_match_count"], ["partial_timeout", "_partial_timer"],
                ["CommandKeyParser"], ["CommandRunner"], ["parse_all"], ["Command.run", "command.py"], ["_get_call_args", "self.handler"],
            ],
        },
    },
];

export function gradeFlowAnswer(task, answerText) {
    const lower = String(answerText || "").toLowerCase();
    const missed = task.rubric.hops.filter((group) => !group.some((needle) => lower.includes(needle.toLowerCase())));
    const total = task.rubric.hops.length;
    const fileHits = task.goldFiles.filter((file) => lower.includes(file.split("/").slice(-2).join("/").toLowerCase())
        || lower.includes(file.split("/").pop().toLowerCase())).length;
    const score = (total - missed.length) / total;
    return { score, passed: score >= FLOW_PASS_RATIO && fileHits >= task.rubric.minFileHits, matched: total - missed.length, total, missed: missed.map((g) => g[0]), fileHits };
}

function computeFlowLocks(tasks = FLOW_TASKS) {
    return Object.fromEntries(tasks.map((t) => [t.id, createHash("sha256")
        .update(JSON.stringify({ id: t.id, repo: t.repo, prompt: t.prompt, goldFiles: t.goldFiles, rubric: t.rubric })).digest("hex")]));
}

export function verifyFlowHoldoutLockFile(lockPath = FLOW_HOLDOUT_LOCK_PATH) {
    if (!existsSync(lockPath)) return { ok: false, error: `Missing holdout lock file: ${lockPath}` };
    const stored = JSON.parse(readFileSync(lockPath, "utf8")).locks ?? {};
    const current = computeFlowLocks();
    const mismatches = [...new Set([...Object.keys(stored), ...Object.keys(current)])].filter((id) => stored[id] !== current[id]);
    return mismatches.length ? { ok: false, error: `Flow holdout changed: ${mismatches.join(", ")}`, mismatches } : { ok: true, lockedCount: Object.keys(current).length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes("--write-lock")) {
    writeFileSync(FLOW_HOLDOUT_LOCK_PATH, `${JSON.stringify({ lockedCount: FLOW_TASKS.length, locks: computeFlowLocks() }, null, 2)}\n`);
}
