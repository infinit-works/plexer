/**
 * Offline tuning and holdout questions for `plexer explore` (`bench/explore-eval.js`).
 *
 * `goldSymbols` is the hand-traced path a correct answer has to show. Repositories do not overlap the live
 * flow suite (`bench/v3/flow-tasks.js`), so tuning here cannot leak into the live benchmark.
 */
export const EXPLORE_TASKS = [
    // Plain "how does X work" questions.
    { id: "E1", split: "train", repo: "self", query: "how does an edit trigger a background graph refresh in the daemon and when is it debounced", goldSymbols: ["scheduleRefreshForState", "computeRefreshDebounceMs", "launchRepoRefreshJob", "createBackgroundRefreshRunner"] },
    { id: "E2", split: "train", repo: "self", query: "what happens when Claude runs a piped grep, does the hook rewrite it", goldSymbols: ["handleHostPreTool", "evaluateAgyPreTool", "handleRunCommandPreTool", "rewriteShellExplorationCommand"] },
    { id: "E3", split: "train", repo: "cobalt-cli", query: "how are command line arguments parsed and converted into typed values before the command callback runs", goldSymbols: ["make_context", "parse_args", "handle_parse_result", "consume_value", "process_value", "type_cast_value", "invoke"] },
    { id: "E4", split: "train", repo: "helios-ledger", query: "how does a transfer get validated, charged fees, and posted to the ledger", goldSymbols: ["ClearingDispatcher", "validateClearingRequest", "postClearedTransfer", "computeSettlementFeeSplit"] },
    { id: "E5", split: "train", repo: "vortex-ui", query: "how does setting a signal update a computed value and when do subscribers run", goldSymbols: ["signal", "computed", "enqueueFlush", "flushPending"] },
    { id: "E6", split: "train", repo: "vault-mail", query: "how is a saved login decrypted and used to sign the user in automatically", goldSymbols: ["_autologin", "getCredentialsByUserId", "decrypt", "resumeSession"] },
    { id: "E7", split: "holdout", repo: "cobalt-cli", query: "how does shell tab completion work out which suggestions to show", goldSymbols: ["shell_complete", "get_completion_class", "get_completions", "_resolve_context", "_resolve_incomplete"] },
    { id: "E8", split: "holdout", repo: "kestrel-mesh", query: "how is a queued job admitted, leased to a worker, and retried or quarantined when it fails", goldSymbols: ["submit", "admit", "acquire", "handle_failure", "schedule_or_quarantine", "compute_retry_delay_ms"] },
    { id: "E9", split: "holdout", repo: "self", query: "how does renaming a symbol find its call sites and roll back when tests fail", goldSymbols: ["applyPlexerRename", "collectRenameCandidates", "planSingleFileRename", "commitPlannedRenames", "rollbackRenameFiles"] },
    { id: "E10", split: "holdout", repo: "vault-mail", query: "what happens to stored credentials when the user picks a different encryption mode", goldSymbols: ["applyKeyringCipherMode", "migrateCredentialsKey", "installKeyringMasterSecret"] },
    // Endpoint pairs: the path between two named symbols.
    { id: "P1", split: "train", repo: "helios-ledger", query: "ClearingDispatcher computeSettlementFeeSplit", goldSymbols: ["postClearedTransfer"], minHops: 2 },
    { id: "P2", split: "train", repo: "self", query: "handleHostPreTool rewriteShellExplorationCommand", goldSymbols: ["evaluateAgyPreTool", "handleRunCommandPreTool"], minHops: 3 },
    { id: "P3", split: "holdout", repo: "kestrel-mesh", query: "MeshDispatcher compute_retry_delay_ms", goldSymbols: ["schedule_or_quarantine"], minHops: 2 },
    { id: "P4", split: "holdout", repo: "self", query: "applyPlexerRename loadGraphCached", goldSymbols: ["loadGraphCached"], minHops: 1 },
    // One named symbol: body plus who uses it.
    { id: "S1", split: "train", repo: "helios-ledger", query: "computeSettlementFeeSplit", goldSymbols: ["postClearedTransfer"] },
    { id: "S2", split: "holdout", repo: "kestrel-mesh", query: "schedule_or_quarantine", goldSymbols: ["handle_failure", "compute_retry_delay_ms"] },
    // The same kinds of question the way people type them: several sentences, with context and answer instructions.
    { id: "L1", split: "train", repo: "cobalt-cli", query: "In this command line toolkit, how does what the user typed become typed values passed to the function that runs the command? Trace it from the entry point to the callback, including how defaults and environment variables are picked, and what happens when a value is invalid.", goldSymbols: ["make_context", "parse_args", "handle_parse_result", "consume_value", "process_value", "type_cast_value", "invoke"] },
    { id: "L2", split: "train", repo: "helios-ledger", query: "When a transfer comes in, how does it end up posted in the ledger? Follow it from the dispatcher to the journal, including how duplicates are handled and how fees are split.", goldSymbols: ["ClearingDispatcher", "validateClearingRequest", "postClearedTransfer", "computeSettlementFeeSplit"] },
    { id: "L3", split: "train", repo: "vault-mail", query: "In this mail client, what happens between opening the app with a saved account and being signed in? Trace the stored login from where it is read and decrypted to the resumed session, and explain what happens when the session has expired.", goldSymbols: ["_autologin", "getCredentialsByUserId", "decrypt", "resumeSession"] },
    { id: "L4", split: "train", repo: "self", query: "In this code graph tool, what happens between saving a file and the daemon answering from an updated graph? Trace how the change is noticed, how repeated edits are debounced, and where the refresh runs.", goldSymbols: ["scheduleRefreshForState", "computeRefreshDebounceMs", "launchRepoRefreshJob", "createBackgroundRefreshRunner"] },
    { id: "L5", split: "train", repo: "vortex-ui", query: "How does changing a signal in this UI library reach the components that depend on it? Follow the update through derived values and the scheduler, and explain the order that subscribers run in.", goldSymbols: ["signal", "computed", "enqueueFlush", "flushPending"] },
    { id: "L6", split: "holdout", repo: "cobalt-cli", query: "In this command line toolkit, what happens when someone presses tab in their shell? Trace it from the completion request to the list of suggestions, including how it works out which command and option are being completed.", goldSymbols: ["shell_complete", "get_completion_class", "get_completions", "_resolve_context", "_resolve_incomplete"] },
    { id: "L7", split: "holdout", repo: "kestrel-mesh", query: "In this job scheduler, follow a job from being submitted to being leased by a worker, and explain what happens to it when it keeps failing.", goldSymbols: ["submit", "admit", "acquire", "handle_failure", "schedule_or_quarantine", "compute_retry_delay_ms"] },
    { id: "L8", split: "holdout", repo: "self", query: "In this code graph tool, how does renaming a function across many files work? Trace it from finding the places to change to writing the files, including what happens when the tests fail afterwards.", goldSymbols: ["applyPlexerRename", "collectRenameCandidates", "planSingleFileRename", "commitPlannedRenames", "rollbackRenameFiles"] },
];

/** Prompts the Claude hook must not answer with a code flow. */
export const OFF_TOPIC_QUESTIONS = [
    ["helios-ledger", "how does photosynthesis work in plants"], ["self", "how does kubernetes schedule pods onto nodes"],
    ["vault-mail", "what happens when a pull request targets a protected branch"], ["vortex-ui", "how is the weather in Paris changing this week"],
    ["cobalt-cli", "how does a mortgage work? Explain what happens when interest rates go up, and trace the effect on monthly payments."],
    ["helios-ledger", "how do airplanes stay in the air? Follow the flow of air from the front of the wing to the back, and explain what happens when the angle is too steep."],
    ["self", "how does the immune system respond to a virus? Trace it from first contact to recovery, including how memory cells are made."],
];
