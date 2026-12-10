import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph } from "../src/index.js";
import { runHealthCli } from "../src/health/cli.js";

const CLI_BIN = fileURLToPath(new URL("../bin/plexer.js", import.meta.url));
const created = [];

function makeTempDir(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    created.push(dir);
    return dir;
}

function initGit(cwd) {
    const git = (args) =>
        execFileSync("git", args, {
            cwd,
            stdio: "pipe",
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: "Test",
                GIT_AUTHOR_EMAIL: "test@example.com",
                GIT_COMMITTER_NAME: "Test",
                GIT_COMMITTER_EMAIL: "test@example.com",
            },
        });
    git(["init", "-q"]);
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);
}

function runCli(args, cwd) {
    return spawnSync(process.execPath, [CLI_BIN, ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, PLEXER_NO_DAEMON: "1" },
    });
}

after(() => {
    for (const dir of created) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            /* ignore cleanup errors */
        }
    }
});

describe("plexer health CLI (5-verb runHealthCli, formats, exit codes, & top-level move)", () => {
    it("exercises scan, check, tree, fix --dry-run/--apply, review --prepare/--import, SARIF, --fail-on, and top-level plexer move", async () => {
        const repo = makeTempDir("plexer-hcli-");
        mkdirSync(join(repo, "src", "core"), { recursive: true });
        mkdirSync(join(repo, "src", "app"), { recursive: true });
        writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "hcli-demo", main: "src/app/main.js" }), "utf8");
        writeFileSync(
            join(repo, "src", "core", "calc.js"),
            [
                "export function calcTotal(a, b) {",
                "    console.log('DEBUG calc', a, b);",
                "    return a + b;",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "app", "main.js"),
            [
                'import { calcTotal } from "../core/calc.js";',
                "export function main() {",
                "    return calcTotal(2, 3);",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        initGit(repo);
        await buildGraph(repo, { force: true });

        // 1. In-process Contract A `runHealthCli`: scan --format json & --save
        let capOut = "";
        let capErr = "";
        const scanRc = await runHealthCli(["scan", "--format", "json", "--save"], {
            repoRoot: repo,
            cwd: repo,
            stdout: (s) => { capOut += s; },
            stderr: (s) => { capErr += s; },
        });
        assert.equal(scanRc, 0, capErr);
        const scanJson = JSON.parse(capOut);
        assert.equal(typeof scanJson.score?.objective, "number");
        assert.ok(scanJson.findings.some((f) => f.rule === "debug_log"));

        // 2. SARIF 2.1.0 output via live CLI
        const sarifRes = runCli(["health", "scan", "--format", "sarif", "--stateless"], repo);
        assert.equal(sarifRes.status, 0, sarifRes.stderr);
        const sarif = JSON.parse(sarifRes.stdout);
        assert.equal(sarif.version, "2.1.0");
        assert.ok(Array.isArray(sarif.runs?.[0]?.results));

        // 3. `plexer health tree`
        const treeRes = runCli(["health", "tree", "--depth", "3"], repo);
        assert.equal(treeRes.status, 0, treeRes.stderr);
        assert.match(treeRes.stdout, /src/);

        // 4. `plexer health check --fail-on high` exits 1 when diff introduces empty catch
        writeFileSync(
            join(repo, "src", "app", "main.js"),
            [
                'import { calcTotal } from "../core/calc.js";',
                "export function main() {",
                "    try { return calcTotal(2, 3); } catch (e) {}",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        const checkFail = runCli(["health", "check", "--fail-on", "high"], repo);
        assert.equal(checkFail.status, 1, `expected exit 1 on high finding, got stdout=${checkFail.stdout}`);
        assert.match(checkFail.stdout, /empty_catch/);

        // 5. `plexer health fix debug-logs` (dry-run default, then --apply)
        const fixDry = runCli(["health", "fix", "debug-logs"], repo);
        assert.equal(fixDry.status, 0, fixDry.stderr);
        assert.ok(readFileSync(join(repo, "src", "core", "calc.js"), "utf8").includes("console.log"), "dry-run must not modify file");

        const fixApply = runCli(["health", "fix", "debug-logs", "--apply"], repo);
        assert.equal(fixApply.status, 0, fixApply.stderr);
        assert.equal(readFileSync(join(repo, "src", "core", "calc.js"), "utf8").includes("console.log"), false, "--apply must remove debug log");

        // 6. `plexer health review --prepare` and `--import`
        const prepRes = runCli(["health", "review", "--prepare", "--diff"], repo);
        assert.equal(prepRes.status, 0, prepRes.stderr);
        assert.match(prepRes.stdout, /architecture|contracts|security/i);

        const reviewFile = join(repo, "review-in.json");
        writeFileSync(
            reviewFile,
            JSON.stringify({
                findings: [
                    {
                        lens: "contracts",
                        severity: "medium",
                        file: "src/app/main.js",
                        symbol: "main",
                        line: 2,
                        message: "Swallowed calculation failure obscures contract breach",
                    },
                ],
            }),
            "utf8",
        );
        const impRes = runCli(["health", "review", "--import", reviewFile], repo);
        assert.equal(impRes.status, 0, impRes.stderr);

        // 7. Top-level `plexer move` rewrites imports cleanly
        const moveDry = runCli(["move", "src/core/calc.js", "src/core/math.js", "--dry-run"], repo);
        assert.equal(moveDry.status, 0, moveDry.stderr);
        assert.equal(existsSync(join(repo, "src", "core", "calc.js")), true);

        const moveReal = runCli(["move", "src/core/calc.js", "src/core/math.js"], repo);
        assert.equal(moveReal.status, 0, moveReal.stderr);
        assert.equal(existsSync(join(repo, "src", "core", "math.js")), true);
        assert.equal(existsSync(join(repo, "src", "core", "calc.js")), false);
        assert.match(readFileSync(join(repo, "src", "app", "main.js"), "utf8"), /\.\.\/core\/math\.js/);

        // 8. Unknown options exit 2 with crisp hints to valid flags/subcommands
        const badOpt = runCli(["health", "scan", "--nonexistent-flag"], repo);
        assert.equal(badOpt.status, 2);
        assert.match(badOpt.stderr, /Unknown health option "--nonexistent-flag"/);
        assert.match(badOpt.stderr, /Valid verbs:.*scan.*check.*tree.*fix.*review.*trend/);

        const clearOpt = runCli(["health", "--clear"], repo);
        assert.equal(clearOpt.status, 2);
        assert.match(clearOpt.stderr, /--stateless|--no-save/);

        const typoOpt = runCli(["health", "scan", "--nosave"], repo);
        assert.equal(typoOpt.status, 2);
        assert.match(typoOpt.stderr, /--no-save/);

        const fuzzyOpt = runCli(["health", "scan", "--statles"], repo);
        assert.equal(fuzzyOpt.status, 2);
        assert.match(fuzzyOpt.stderr, /Did you mean `--stateless`/);

        // --no-save and --format=json work cleanly
        const noSaveCheck = runCli(["health", "check", "--no-save", "--format=json"], repo);
        assert.equal(noSaveCheck.status, 0, noSaveCheck.stderr);
        assert.equal(typeof JSON.parse(noSaveCheck.stdout).score?.objective, "number");
    });

    it("detects generic public-export doc drift in README.md, llms.txt, llms-full.txt, and .luaudocs via plexer health scan", async () => {
        const repo = makeTempDir("plexer-hcli-docdrift-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, ".luaudocs"), { recursive: true });
        writeFileSync(
            join(repo, "src", "api.js"),
            "export function createClient() { return {}; }\nexport function closeClient() { return true; }\n",
            "utf8",
        );
        writeFileSync(
            join(repo, "README.md"),
            "# Demo\n\nValid: [createClient](src/api.js#createClient) and `src/api.js#closeClient`.\nStale: [removedApi](src/api.js#removedApi).\n",
            "utf8",
        );
        writeFileSync(
            join(repo, "llms.txt"),
            "# Demo\n- [createClient](src/api.js#createClient)\n- [legacyExport](src/api.js#legacyExport)\n",
            "utf8",
        );
        writeFileSync(
            join(repo, "llms-full.txt"),
            "# Full API\nSee `src/api.js#droppedHelper` and [createClient](src/api.js#createClient).\n",
            "utf8",
        );
        writeFileSync(
            join(repo, ".luaudocs", "guide.md"),
            "# Guide\nSee [oldEntry](../src/api.js#oldEntry) and [createClient](../src/api.js#createClient).\n",
            "utf8",
        );
        await buildGraph(repo, { force: true });

        let capOut = "";
        let capErr = "";
        const rc = await runHealthCli(["scan", "--format", "json", "--no-save"], {
            repoRoot: repo,
            cwd: repo,
            stdout: (s) => { capOut += s; },
            stderr: (s) => { capErr += s; },
        });
        assert.equal(rc, 0, capErr);
        const res = JSON.parse(capOut);
        const brokenLinks = res.findings.filter((f) => f.rule === "broken_link");
        const byFileAndSym = new Set(brokenLinks.map((f) => `${f.file}:${f.symbol}`));
        assert.ok(byFileAndSym.has("README.md:src/api.js#removedApi"), `missing README drift in ${JSON.stringify([...byFileAndSym])}`);
        assert.ok(byFileAndSym.has("llms.txt:src/api.js#legacyExport"), `missing llms.txt drift in ${JSON.stringify([...byFileAndSym])}`);
        assert.ok(byFileAndSym.has("llms-full.txt:src/api.js#droppedHelper"), `missing llms-full.txt drift in ${JSON.stringify([...byFileAndSym])}`);
        assert.ok(byFileAndSym.has(".luaudocs/guide.md:../src/api.js#oldEntry"), `missing .luaudocs drift in ${JSON.stringify([...byFileAndSym])}`);
        assert.equal(brokenLinks.some((f) => String(f.symbol || "").includes("createClient") || String(f.symbol || "").includes("closeClient")), false);
    });
});
