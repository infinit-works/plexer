/**
 * Failure-preserving terminal output compressor re-export (`src/hooks/engine/exec-compress.js`).
 * Canonical implementation lives in `src/exec/compress.js` so `plexer exec` and hooks share one engine.
 */
export {
    classifyExecFilterKind,
    compressCommandOutput,
    compressExecOutput,
    extractFailureBlocks,
    isCacheableReadOnlyCommand,
    isCompoundShellCommand,
    isFailureLine,
    isPassingBoilerplateLine,
    shouldAutoCompressCommand,
} from '../../exec/compress.js';
