/** How much context a model gets, by its size and effort. */
const modelStr = (input) =>
    String(input?.modelName ?? input?.model ?? input?.agentModel ?? "")
        .trim()
        .toLowerCase();
const effortStr = (input) =>
    String(input?.effort ?? "")
        .trim()
        .toLowerCase();

function isExtraHighEffortInput(input) {
    const eff = effortStr(input);
    return eff === "xhigh" || eff === "extra" || /(?:^|[-_\s(])(?:xhigh|extra)(?:$|[)\s_-])/.test(modelStr(input));
}

function isHighOrExtraHighEffortInput(input) {
    return (
        isExtraHighEffortInput(input) ||
        effortStr(input) === "high" ||
        /(?:^|[-_\s(])high(?:$|[)\s_-])/.test(modelStr(input))
    );
}

export function resolveBudgetTier(input = {}, opts = {}) {
    const explicit = String(opts?.budgetTier ?? opts?.qualityProfile ?? "")
        .trim()
        .toLowerCase();
    if (explicit === "compact" || explicit === "default" || explicit === "high") return explicit;
    if (isHighOrExtraHighEffortInput(input)) return "high";
    const eff = effortStr(input);
    const m = modelStr(input);
    if (eff === "low" || /(?:^|[-_\s(])(?:flash|lite|mini|low)(?:$|[)\s_-])/.test(m)) return "compact";
    return "default";
}
