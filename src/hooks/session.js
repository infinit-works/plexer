export { agyTempDir, agyLastRepoPath, readAgyLastRepo, writeAgyLastRepo } from '../util/state.js';
export * from '../util/session.js';

export const MAX_MID_LOOP_HINTS_PER_SESSION = 5;

export function isMidLoopExhausted(agyState) {
    const emitted = Array.isArray(agyState?.midLoopEmittedFiles) ? agyState.midLoopEmittedFiles : [];
    return emitted.length >= MAX_MID_LOOP_HINTS_PER_SESSION || Boolean(agyState?.midLoopHintEmitted && emitted.length === 0);
}
