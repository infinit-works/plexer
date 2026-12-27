/** Which files count as source, and which of those are tests, examples or benchmarks. */
export const SOURCE = { typescript: /\.tsx?$/, python: /\.py$/, go: /\.go$/, rust: /\.rs$/, luau: /\.luau$/ };
export const isTest = (file) =>
    /(?:^|\/)(?:tests?|testsuite|benches|bench|examples|_examples|docs|runtime-tests|perf-measures|benchmarks)\/|[._]test\.\w+$|(?:^|\/)test_|conftest/.test(
        file,
    );
