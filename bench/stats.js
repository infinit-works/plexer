/** Mulberry32: a repeatable random sequence, so samples and ranges never change between runs. */
export function seededRng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Linear interpolation between the two nearest values. Infinity ("never") survives only where it belongs. */
export function quantile(values, q) {
    const sorted = [...values].sort((a, b) => a - b),
        at = (sorted.length - 1) * q,
        low = sorted[Math.floor(at)],
        high = sorted[Math.ceil(at)];
    return low === high ? low : low + (high - low) * (at % 1);
}

export const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

/** 95% range of a statistic when whole items are drawn again with replacement. */
export function bootstrapRange(items, statistic, draws = 1000) {
    const random = seededRng(7);
    const results = Array.from({ length: draws }, () =>
        statistic(items.map(() => items[Math.floor(random() * items.length)])),
    ).sort((a, b) => a - b);
    return [results[Math.floor(draws * 0.025)], results[Math.floor(draws * 0.975)]];
}
