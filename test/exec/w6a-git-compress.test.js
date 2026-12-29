import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { compressCommandOutput } from "../../src/exec/compress.js";
import { filterGitOutput } from "../../src/exec/filters/git.js";
import { runExecCommand } from "../../src/exec/run.js";

function withTempDir(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("Wave 6A compact git log / show / diff compression in plexer exec", () => {
    it("strips commit trailers, GPG signatures, and merge body noise while preserving commit hashes and subjects", () => {
        const rawLog = [
            "commit a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 (HEAD -> main)",
            "Merge: 1111111 2222222",
            "Author: Alex Rivera <alex@example.com>",
            "Date:   Mon Dec 28 12:00:00 2026 -0600",
            "",
            "    Merge pull request #412 from team/fix-timeout",
            "",
            "    * commit '2222222':",
            "      chore: update timeout default",
            "      test: add retry unit test",
            "    Signed-off-by: Alex Rivera <alex@example.com>",
            "    Reviewed-by: Sam Lee <sam@example.com>",
            "",
            "commit 99887766554433221100aabbccddeeff00112233",
            "Author: Sam Lee <sam@example.com>",
            "Date:   Sun Dec 27 09:30:00 2026 -0600",
            "gpgsig -----BEGIN PGP SIGNATURE-----",
            " iQIzBAABCAAdFiEE1234567890abcdef",
            " -----END PGP SIGNATURE-----",
            "",
            "    fix(scheduler): prevent duplicate retry backoff",
            "",
            "    Keep exponential delay capped at 30s.",
            "    Reset attempt counter after healthy ack.",
            "    Extra verbose paragraph line 3 that should be omitted in compact log.",
            "    Extra verbose paragraph line 4 that should be omitted in compact log.",
            "    Signed-off-by: Sam Lee <sam@example.com>",
            "    Co-authored-by: Pat Kim <pat@example.com>",
            "    Change-Id: I1234567890abcdef",
            "",
        ].join("\n");

        const res = compressCommandOutput("git log -n 2", rawLog, { exitCode: 0, maxBytes: 4000 });
        assert.equal(res.kind, "git");
        assert.ok(
            res.compressedBytes < res.rawBytes * 0.55,
            `expected strong compression: ${res.compressedBytes}/${res.rawBytes}`,
        );
        assert.match(res.text, /a1b2c3d4 \(2026-12-28, Alex Rivera\) \(HEAD -> main\): Merge pull request #412/);
        assert.match(res.text, /99887766 \(2026-12-27, Sam Lee\): fix\(scheduler\): prevent duplicate retry backoff/);
        assert.match(res.text, /Keep exponential delay capped at 30s/);
        assert.doesNotMatch(res.text, /Signed-off-by:|Reviewed-by:|Co-authored-by:|Change-Id:|PGP SIGNATURE/);
        assert.doesNotMatch(res.text, /commit '2222222'|Extra verbose paragraph line 3/);
    });

    it("collapses binary patches and long lockfile diffs while preserving touched file stats and key code hunks", () => {
        const lockHunks = Array.from({ length: 60 }, (_, i) => [
            `-  "pkg-${i}": "1.0.${i}",`,
            `+  "pkg-${i}": "1.1.${i}",`,
        ]).flat();
        const rawShow = [
            "commit 1234567890abcdef1234567890abcdef12345678",
            "Author: Casey Ng <casey@example.com>",
            "Date:   Mon Dec 28 16:45:00 2026 -0600",
            "",
            "    feat(parser): support strict trailing commas",
            "",
            "diff --git a/assets/logo.png b/assets/logo.png",
            "index 0000000..1111111 100644",
            "GIT binary patch",
            "literal 4096",
            ...Array.from({ length: 40 }, () => "zcmV<0000000000000000000000000000000000000000000000000000000000000"),
            "",
            "diff --git a/package-lock.json b/package-lock.json",
            "index 2222222..3333333 100644",
            "--- a/package-lock.json",
            "+++ b/package-lock.json",
            "@@ -1,60 +1,60 @@",
            ...lockHunks,
            "diff --git a/src/parser.js b/src/parser.js",
            "index 4444444..5555555 100644",
            "--- a/src/parser.js",
            "+++ b/src/parser.js",
            "@@ -10,4 +10,5 @@",
            " export function parseList(src) {",
            "-    return src.split(',');",
            "+    return src.split(',').filter(Boolean);",
            " }",
        ].join("\n");

        const res = compressCommandOutput("git show HEAD", rawShow, { exitCode: 0, maxBytes: 4000 });
        assert.equal(res.kind, "git");
        assert.ok(
            res.compressedBytes < res.rawBytes * 0.25,
            `expected >75% savings: ${res.compressedBytes}/${res.rawBytes}`,
        );
        assert.match(res.text, /12345678 \(2026-12-28, Casey Ng\): feat\(parser\): support strict trailing commas/);
        assert.match(res.text, /=== assets\/logo\.png \(binary, diff omitted\) ===/);
        assert.match(res.text, /=== package-lock\.json \(\+60\/-60, lockfile\/generated diff omitted\) ===/);
        assert.match(res.text, /=== src\/parser\.js ===/);
        assert.match(res.text, /\+ {4}return src\.split\(','\)\.filter\(Boolean\);/);
        assert.doesNotMatch(res.text, /zcmV<000|pkg-35/);
    });

    it("compresses medium 1-5KB git log/show via runExecCommand, obeys never_worse, and preserves --raw & JSON bypass", async () => {
        await withTempDir("plexer-w6a-git-exec-", async (repo) => {
            const runGit = (...args) =>
                execFileSync("git", args, {
                    cwd: repo,
                    encoding: "utf8",
                    env: {
                        ...process.env,
                        GIT_AUTHOR_NAME: "Test Dev",
                        GIT_AUTHOR_EMAIL: "dev@example.com",
                        GIT_COMMITTER_NAME: "Test Dev",
                        GIT_COMMITTER_EMAIL: "dev@example.com",
                    },
                });
            runGit("init", "-q");
            mkdirSync(join(repo, "src"), { recursive: true });
            for (let i = 1; i <= 10; i++) {
                writeFileSync(join(repo, "src", "app.js"), `export const rev = ${i};\n`, "utf8");
                runGit("add", "src/app.js");
                runGit(
                    "commit",
                    "-q",
                    "-m",
                    `feat(app): revision ${i}\n\nSigned-off-by: Test Dev <dev@example.com>\nReviewed-by: Peer <peer@example.com>`,
                );
            }

            // Medium git log (~2 KB): compressed rather than skipped by SMALL_RAW_BYPASS
            let compOut = "";
            const compRes = await runExecCommand(["--cwd", repo, "--", "git", "log", "-n", "10"], {
                out: (s) => {
                    compOut += s;
                },
                err: () => {},
            });
            assert.equal(compRes.exitCode, 0);
            assert.ok(compRes.rawBytes > 1000 && compRes.rawBytes < 6000, `rawBytes=${compRes.rawBytes}`);
            assert.ok(
                compRes.compressedBytes < compRes.rawBytes * 0.65,
                `expected git log compression: ${compRes.compressedBytes}/${compRes.rawBytes}`,
            );
            assert.match(compOut, /feat\(app\): revision 10/);
            assert.doesNotMatch(compOut, /Signed-off-by:|Author: Test Dev/);

            // --raw bypass preserves exact uncompressed git log output
            let rawOut = "";
            const rawRes = await runExecCommand(["--raw", "--cwd", repo, "--", "git", "log", "-n", "2"], {
                out: (s) => {
                    rawOut += s;
                },
                err: () => {},
            });
            assert.equal(rawRes.exitCode, 0);
            assert.equal(rawRes.compressedBytes, rawRes.rawBytes);
            assert.match(rawOut, /Author: Test Dev/);
            assert.match(rawOut, /Signed-off-by:/);

            // Already-compact `git log --oneline` obeys never_worse (no inflation)
            let onelineOut = "";
            const onelineRes = await runExecCommand(["--cwd", repo, "--", "git", "log", "--oneline", "-n", "5"], {
                out: (s) => {
                    onelineOut += s;
                },
                err: () => {},
            });
            assert.equal(onelineRes.exitCode, 0);
            assert.ok(onelineRes.compressedBytes <= onelineRes.rawBytes);
            assert.match(onelineOut, /feat\(app\): revision 10/);

            // Explicit JSON command and JSON payload bypass git filter untouched
            const jsonPayload = JSON.stringify({ sha: "12345678", subject: "test" });
            const jsonCmdRes = compressCommandOutput("git log --format=json -n 1", jsonPayload, { exitCode: 0 });
            assert.equal(jsonCmdRes.text, jsonPayload);
            assert.equal(jsonCmdRes.kind, "json");
            const jsonFilterRes = filterGitOutput("git log -n 1", jsonPayload, { maxBytes: 4000 });
            assert.equal(jsonFilterRes.text, jsonPayload);
            assert.equal(jsonFilterRes.filtered, false);
        });
    });

    it("preserves subsequent commits in git log -p across non-ISO dates (--date=relative, --date=rfc, missing Date) after binary and lockfile diffs", () => {
        const lockHunks = Array.from({ length: 24 }, (_, i) => [
            `-  "dep-${i}": "1.0.${i}",`,
            `+  "dep-${i}": "2.0.${i}",`,
        ]).flat();
        const cases = [
            {
                label: "--date=relative after binary patch",
                cmd: "git log -p --date=relative -n 2",
                raw: [
                    "commit 1111aaaa2222bbbb3333cccc4444dddd5555eeee",
                    "Author: Alex Rivera <alex@example.com>",
                    "Date:   2 days ago",
                    "",
                    "    chore(assets): refresh sprite icon",
                    "",
                    "diff --git a/assets/icon.png b/assets/icon.png",
                    "index 0000000..1111111 100644",
                    "GIT binary patch",
                    "literal 2048",
                    ...Array.from(
                        { length: 20 },
                        () => "zcmV<0000000000000000000000000000000000000000000000000000000000000",
                    ),
                    "",
                    "commit 9999ffff8888eeee7777dddd6666cccc5555bbbb",
                    "Author: Sam Lee <sam@example.com>",
                    "Date:   5 days ago",
                    "",
                    "    fix(retry): preserve deadline budget on reconnect",
                    "",
                    "    Keep remaining milliseconds monotonic across socket resets.",
                    "",
                    "diff --git a/src/retry.js b/src/retry.js",
                    "index 1234567..89abcde 100644",
                    "--- a/src/retry.js",
                    "+++ b/src/retry.js",
                    "@@ -4,3 +4,4 @@",
                    " export function nextDelay(rem) {",
                    "-    return rem;",
                    "+    return Math.max(0, rem);",
                    " }",
                ].join("\n"),
                expectCommit2Hash: /9999ffff/,
                expectCommit2Subj: /fix\(retry\): preserve deadline budget on reconnect/,
                expectCommit2Body: /Keep remaining milliseconds monotonic/,
                expectCommit2Diff: /\+ {4}return Math\.max\(0, rem\);/,
            },
            {
                label: "--date=rfc after collapsed >12L lockfile diff",
                cmd: "git log -p --date=rfc -n 2",
                raw: [
                    "commit aaaa1111bbbb2222cccc3333dddd4444eeee5555",
                    "Author: Casey Ng <casey@example.com>",
                    "Date:   Mon, 28 Dec 2026 16:45:00 -0600",
                    "",
                    "    chore(deps): bump workspace lockfile",
                    "",
                    "diff --git a/package-lock.json b/package-lock.json",
                    "index 2222222..3333333 100644",
                    "--- a/package-lock.json",
                    "+++ b/package-lock.json",
                    "@@ -1,24 +1,24 @@",
                    ...lockHunks,
                    "commit ffff9999eeee8888dddd7777cccc6666bbbb5555",
                    "Author: Pat Kim <pat@example.com>",
                    "Date:   Sun, 27 Dec 2026 09:15:00 -0600",
                    "",
                    "    feat(queue): cap inflight burst slots",
                    "",
                    "    Enforce strict upper bound per worker.",
                    "",
                    "diff --git a/src/queue.js b/src/queue.js",
                    "index 3333333..4444444 100644",
                    "--- a/src/queue.js",
                    "+++ b/src/queue.js",
                    "@@ -1,3 +1,4 @@",
                    " export function maxSlots(n) {",
                    "-    return n;",
                    "+    return Math.min(n, 64);",
                    " }",
                ].join("\n"),
                expectCommit2Hash: /ffff9999 \(2026-12-27, Pat Kim\):/,
                expectCommit2Subj: /feat\(queue\): cap inflight burst slots/,
                expectCommit2Body: /Enforce strict upper bound per worker/,
                expectCommit2Diff: /\+ {4}return Math\.min\(n, 64\);/,
            },
            {
                label: "Author without Date after collapsed lockfile diff",
                cmd: "git log -p -n 2",
                raw: [
                    "commit 1234aaaa5678bbbb9012cccc3456dddd7890eeee",
                    "Author: Dev One <one@example.com>",
                    "",
                    "    chore: update lockfile",
                    "",
                    "diff --git a/Cargo.lock b/Cargo.lock",
                    "index 1111111..2222222 100644",
                    "--- a/Cargo.lock",
                    "+++ b/Cargo.lock",
                    "@@ -1,24 +1,24 @@",
                    ...lockHunks,
                    "commit fedc9876ba543210fedc9876ba543210fedc9876",
                    "Author: Dev Two <two@example.com>",
                    "",
                    "    fix(codec): handle empty frame",
                    "",
                    "diff --git a/src/codec.rs b/src/codec.rs",
                    "index 5555555..6666666 100644",
                    "--- a/src/codec.rs",
                    "+++ b/src/codec.rs",
                    "@@ -1,3 +1,4 @@",
                    " pub fn decode(buf: &[u8]) -> usize {",
                    "-    buf.len()",
                    "+    buf.len().min(1024)",
                    " }",
                ].join("\n"),
                expectCommit2Hash: /fedc9876 \(Dev Two\):/,
                expectCommit2Subj: /fix\(codec\): handle empty frame/,
                expectCommit2Body: null,
                expectCommit2Diff: /\+ {4}buf\.len\(\)\.min\(1024\)/,
            },
        ];

        for (const tc of cases) {
            const res = filterGitOutput(tc.cmd, tc.raw, { maxBytes: 4000 });
            assert.equal(res.filtered, true, `${tc.label}: expected filtered`);
            assert.match(res.text, tc.expectCommit2Hash, `${tc.label}: missing commit 2 hash in:\n${res.text}`);
            assert.match(res.text, tc.expectCommit2Subj, `${tc.label}: missing commit 2 subject in:\n${res.text}`);
            if (tc.expectCommit2Body) {
                assert.match(res.text, tc.expectCommit2Body, `${tc.label}: missing commit 2 body in:\n${res.text}`);
            }
            assert.match(res.text, tc.expectCommit2Diff, `${tc.label}: missing commit 2 diff in:\n${res.text}`);
        }
    });
});
