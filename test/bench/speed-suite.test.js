import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localCall, summarize } from "../../bench/speed.js";
import { speed as cbmSpeed } from "../../bench/tools/codebase-memory.js";
import { searches as codegraphSearches } from "../../bench/tools/codegraph.js";

test("localCall skips duplicate names and prefers declared functions over const bindings", () => {
    const root = mkdtempSync(join(tmpdir(), "plexer-speed-local-"));
    try {
        writeFileSync(
            join(root, "a.ts"),
            [
                "export function dup() {}",
                "export const helper = () => 1;",
                "export function uniqueFn() { return 2; }",
                "function caller() { dup(); helper(); uniqueFn(); }",
            ].join("\n"),
        );
        writeFileSync(join(root, "b.ts"), "export function dup() {}\n");
        const answers = {
            files: ["a.ts", "b.ts"],
            names: ["dup", "helper", "uniqueFn", "caller"],
            definitions: [
                [0, 0, "function", 1],
                [1, 0, "function", 1],
                [0, 1, "function", 2],
                [0, 2, "function", 3],
                [0, 3, "function", 4],
            ],
            refs: [
                [0, 0, 4, 1],
                [2, 0, 4, 1],
                [3, 0, 4, 1],
            ],
            functions: [
                [
                    [1, 1, 1],
                    [2, 2, 2],
                    [3, 3, 3],
                    [4, 4, 4],
                ],
                [[1, 1, 1]],
            ],
        };
        assert.deepEqual(localCall(answers, root), ["a.ts", "uniqueFn"]);

        // Also honors precomputed answers.unique and falls back to unique const when no function declaration matches.
        const constOnly = {
            ...answers,
            refs: [
                [0, 0, 4, 1],
                [2, 0, 4, 1],
            ],
            unique: [false, false, true, true, true],
        };
        assert.deepEqual(localCall(constOnly, root), ["a.ts", "helper"]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("summarize reports median output KB when byte sizes are present", () => {
    assert.deepEqual(summarize([{ ms: 10 }, { ms: 20 }]), { p50: 15, slowest: 20, runs: 2 });
    assert.deepEqual(
        summarize([
            { ms: 10, bytes: 2048 },
            { ms: 30, bytes: 6144 },
        ]),
        { p50: 20, slowest: 30, runs: 2, kb: 4 },
    );
});

test("codebase-memory speed.onBuild captures the stored project name", () => {
    const fakeRoot = "/tmp/bench-cbm-stored-test/my-repo";
    cbmSpeed.onBuild(fakeRoot, JSON.stringify({ project: "normalized-my-repo", status: "indexed" }));
    assert.equal(cbmSpeed.projectName(fakeRoot), "normalized-my-repo");
});

test("codegraph exposes prompt hook in searches", () => {
    assert.equal(typeof codegraphSearches["prompt hook"], "function");
});

test("corpus checkout removes FETCH_HEAD, reflogs, remotes, and future commits", () => {
    const cache = mkdtempSync(join(tmpdir(), "plexer-corpus-iso-"));
    try {
        const repo = join(cache, "repos", "chi");
        mkdirSync(repo, { recursive: true });
        const git = (cwd, ...args) =>
            execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
                cwd,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
            }).trim();
        git(repo, "init", "-q");
        writeFileSync(join(repo, "a.go"), "package chi\n");
        git(repo, "add", ".");
        git(repo, "commit", "-q", "-m", "first");
        const first = git(repo, "rev-parse", "HEAD");
        writeFileSync(join(repo, "a.go"), "package chi\n// second\n");
        git(repo, "add", ".");
        git(repo, "commit", "-q", "-m", "second");
        const second = git(repo, "rev-parse", "HEAD");
        git(repo, "config", "uploadpack.allowAnySHA1InWant", "true");

        const out = execFileSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `import { checkout } from "./bench/corpus.js"; console.log(checkout("chi", "iso-test", ${JSON.stringify(`${second}^`)}));`,
            ],
            {
                cwd: join(import.meta.dirname, "..", ".."),
                env: { ...process.env, PLEXER_BENCH_CACHE: cache },
                encoding: "utf8",
            },
        ).trim();
        assert.ok(existsSync(join(out, ".git")));
        assert.equal(existsSync(join(out, ".git", "FETCH_HEAD")), false);
        assert.equal(existsSync(join(out, ".git", "logs")), false);
        assert.equal(git(out, "remote"), "");
        assert.equal(git(out, "rev-parse", "HEAD"), first);
        assert.throws(() => git(out, "cat-file", "-e", second));
    } finally {
        rmSync(cache, { recursive: true, force: true });
    }
});
