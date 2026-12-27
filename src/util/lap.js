const ON = process.env.PLEXER_TIMES === "1";
let last = 0;

/**
 * For developers: with `PLEXER_TIMES=1`, prints how long the work since the last call took. The first one counts from
 * the start of the process.
 */
export function lap(name) {
    if (!ON) return;
    const now = performance.now();
    process.stderr.write(`${(now - last).toFixed(0).padStart(6)} ms  ${name}\n`);
    last = now;
}
