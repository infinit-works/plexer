// Host CLIs report usage after a call. A local limit stops new work, while
// a provider-side quota is needed to bound charges for calls in flight.
export function liveBudget(argv) {
    if (argv.some((arg) => ['--help', '-h', '--dry-run'].includes(arg))) return 0;
    const i = argv.indexOf('--max-usd');
    const raw = argv[i + 1];
    const amount = Number(raw);
    if (!argv.includes('--live') || i < 0 || argv.lastIndexOf('--max-usd') !== i
        || !/^(?:\d+\.?\d*|\.\d+)$/.test(raw) || !Number.isFinite(amount) || amount <= 0) {
        throw new Error('Live benchmarks require --live and one positive --max-usd amount. Use --dry-run for offline validation.');
    }
    return amount;
}

export function measuredCost(usd) {
    if (!Number.isFinite(usd) || usd <= 0) throw new Error('Missing benchmark usage. Stopping to protect the spend limit.');
    return usd;
}

export function createSpendQueue(limit) {
    measuredCost(limit);
    let spent = 0;
    let tail = Promise.resolve();
    let stopped = false;
    return {
        get spent() { return spent; },
        run(dispatch) {
            const next = tail.then(async () => {
                const atLimit = () => limit - spent <= 8 * Number.EPSILON * limit;
                if (stopped || atLimit()) return null;
                const prior = spent;
                const record = cumulative => {
                    spent = Math.max(spent, prior + measuredCost(cumulative));
                    return atLimit();
                };
                const result = await dispatch(limit - spent, record);
                record(result.apiCostUsd);
                if (result.incomplete) stopped = true;
                return result;
            });
            tail = next.catch(() => { stopped = true; });
            return next;
        },
    };
}
