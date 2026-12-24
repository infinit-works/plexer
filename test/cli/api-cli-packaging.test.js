import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import * as plexerPublicApi from "../../src/index.js";
import { Plexer, askAsync, buildGraph, edgeWalk, federateCallers } from "../../src/index.js";
import { parseCliArgv } from "../../src/cli/argv.js";
import { runCli } from "../../src/cli/cli-main.js";
import { runHealthCli } from "../../src/health/cli.js";
import { antigravityPluginRules, canonicalCoreRules, instructionBody, kiroSteering, windsurfRule } from "../../src/hosts/instructions.js";
import { runRetract } from "../../src/hosts/retract.js";
import { globalSetupTargets, runGlobalSetup } from "../../src/hosts/setup.js";
import { resolveShimPath } from "../../src/util/shim.js";
import { writeWorkspace } from "../../src/workspace/workspace.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
}

function gitCommitAll(dir, message) {
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { cwd: dir });
}

async function captureRunCli(args, cwd, extraIo = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...args], {
            isCaptured: true,
            cwd,
            writeOut: (s) => { stdout += String(s); },
            writeErr: (s) => { stderr += String(s); },
            exit: (code = 0) => {
                const err = new Error(`EXIT:${code}`);
                err.exitCode = Number(code) || 0;
                throw err;
            },
            ...extraIo,
        });
    } catch (err) {
        if (err && typeof err.exitCode === "number") exitCode = err.exitCode;
        else throw err;
    }
    return { exitCode, stdout, stderr };
}

describe("Public API, DTS parity, edgeWalk defaults, and federateCallers depth", () => {
    it("keeps src/index.js exports 1:1 with src/index.d.ts and declares synced runtime fields", () => {
        const dts = readFileSync(join(REPO_ROOT, "src", "index.d.ts"), "utf8");
        const jsExports = Object.keys(plexerPublicApi).sort();
        const dtsExports = new Set();
        for (const m of dts.matchAll(/^export\s+(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z0-9_$]+)/gm)) {
            dtsExports.add(m[1]);
        }
        assert.deepEqual([...dtsExports].sort(), jsExports);
        assert.equal(typeof askAsync, "function");

        for (const token of [
            "configStale: boolean;",
            "artifactLinks?: Array<Record<string, unknown>>;",
            "contractBreaks?: Array<Record<string, unknown>>;",
            "confidenceTiers?: ConfidenceTiers;",
            "partner?: string;",
            "baseRef?: string;",
            "introducedFindings: HealthFinding[];",
            "introducedCount: number;",
            "preExistingCount: number;",
            "ratchet: HealthRatchetResult;",
            "noCache?: boolean;",
            "newOnly?: boolean;",
            "editGen?: number | string | null;",
            "rollbackOnFail?: boolean;",
            "importFromStdin?: boolean;",
            "importIsPayload?: boolean;",
            "groupBy?: string | null;",
            "includePreexisting?: boolean",
            "exportWiring?: boolean;",
            "includeFixtures?: boolean;",
            "includeDocs?: boolean;",
            "lockTimeoutMs?: number;",
            "followNestedRepos?: boolean",
            "in?: string | string[];",
            "gitHistory?: boolean;",
            "suppressExploratorySource?: boolean;",
            "export function askAsync(",
            "pattern: string | string[]",
            "query: string | string[]",
            "shownTargetSpans?: Array<",
        ]) {
            assert.ok(dts.includes(token), `src/index.d.ts must declare: ${token}`);
        }
    });

    it("forwards exportWiring from Plexer.prototype.graph() and gives edgeWalk safe defaults", async () => {
        const repo = makeTempDir("plexer-api-parity-");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "leaf.js"), "export function leafFn() { return 1; }\n", "utf8");
            writeFileSync(join(repo, "src", "mid.js"), "import { leafFn } from './leaf.js';\nexport function midFn() { return leafFn(); }\n", "utf8");

            const client = new Plexer();
            await client.graph(repo, { graphOnly: true, exportWiring: true });
            assert.equal(existsSync(join(repo, "plexer", ".graph", "wiring.json")), true, "Plexer.graph() must forward exportWiring");

            const wiring = JSON.parse(readFileSync(join(repo, "plexer", ".graph", "wiring.json"), "utf8"));
            const leafNode = wiring.nodes.find((n) => n.name === "leafFn");
            assert.ok(leafNode, "expected leafFn node");

            const defaultWalk = edgeWalk(wiring, leafNode);
            assert.ok(Array.isArray(defaultWalk) && defaultWalk.length >= 1, "edgeWalk with omitted direction/depth must walk incoming callers at depth 1");
            assert.ok(defaultWalk.some((h) => h.node?.name === "midFn"));

            const resAsync = await askAsync(repo, "leafFn", { limit: 3 });
            assert.ok(resAsync.hits.length >= 1);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("honors depth: 'all' and numeric strings in federateCallers", async () => {
        const ws = makeTempDir("plexer-fed-depth-");
        try {
            const child = join(ws, "svc");
            mkdirSync(join(child, "src"), { recursive: true });
            writeFileSync(join(child, "src", "a.js"), "export function alphaLeaf() { return 1; }\n", "utf8");
            writeFileSync(join(child, "src", "b.js"), "import { alphaLeaf } from './a.js';\nexport function betaMid() { return alphaLeaf(); }\n", "utf8");
            writeFileSync(join(child, "src", "c.js"), "import { betaMid } from './b.js';\nexport function gammaTop() { return betaMid(); }\n", "utf8");
            await buildGraph(child, { graphOnly: true });
            writeWorkspace(ws, { children: ["svc"] });

            const d1 = federateCallers(ws, undefined, "alphaLeaf", { depth: 1 });
            const dAll = federateCallers(ws, undefined, "alphaLeaf", { depth: "all" });
            const dStr2 = federateCallers(ws, undefined, "alphaLeaf", { depth: "2" });

            const names = (res) => res.matches.flatMap((m) => m.hits.map((h) => h.name || h.id));
            assert.equal(names(d1).some((n) => String(n).includes("gammaTop")), false, "depth 1 should not include 2-hop caller");
            assert.equal(names(dAll).some((n) => String(n).includes("gammaTop")), true, "depth 'all' must include 2-hop caller");
            assert.equal(names(dStr2).some((n) => String(n).includes("gammaTop")), true, "depth '2' must include 2-hop caller");
        } finally {
            rmSync(ws, { recursive: true, force: true });
        }
    });
});

describe("CLI argv flags, hints, health help, map --depth, dossier/status --refresh, blast --lsp/tiers, and viz", () => {
    it("supports repeatable change-signature flags, --apply aliases, clean refactor/health help, and --no-reuse health hints", async () => {
        const refParsed = parseCliArgv([
            "node", "plexer", "refactor", "change-signature", "src/a.js:fn",
            "--add-param", "a = { x: 1, y: 2 }", "--add-param", "b = 3",
            "--pass-arg", "{ x: 1, y: 2 }", "--pass-arg", "3",
            "--remove-param", "old1", "--remove-param", "old2",
            "--rename-param", "u:v", "--rename-param", "p:q",
            "--apply",
        ]);
        assert.equal(refParsed.type, "run");
        assert.deepEqual(refParsed.opts.addParam, ["a = { x: 1, y: 2 }", "b = 3"]);
        assert.deepEqual(refParsed.opts.passArg, ["{ x: 1, y: 2 }", "3"]);
        assert.deepEqual(refParsed.opts.removeParam, ["old1", "old2"]);
        assert.deepEqual(refParsed.opts.renameParam, ["u:v", "p:q"]);

        for (const argv of [
            ["node", "plexer", "patch", "src/a.js:fn", "--body", "x", "--apply"],
            ["node", "plexer", "rename", "oldFn", "newFn", "--apply"],
            ["node", "plexer", "move", "src/a.js", "src/b.js", "--apply"],
        ]) {
            const parsed = parseCliArgv(argv);
            assert.equal(parsed.type, "run", `expected --apply to be accepted on ${argv[2]}`);
            assert.equal(parsed.opts.apply, true);
        }

        const badRef = parseCliArgv(["node", "plexer", "refactor", "change-signature", "--bogus"]);
        assert.equal(badRef.type, "error");
        assert.match(badRef.message, /change-signature <file:sym\|sym>/);

        const rootHelp = parseCliArgv(["node", "plexer", "--help"]);
        assert.equal(rootHelp.type, "help");
        assert.match(rootHelp.text, /health[\s\S]*trend/);
        assert.equal(rootHelp.text.includes("src/health/cli.js"), false);

        let helpOut = "";
        await runHealthCli(["--help"], { stdout: { write: (s) => { helpOut += s; } }, stderr: { write: () => {} } });
        assert.match(helpOut, /--json/);
        assert.match(helpOut, /-f, --format/);
        assert.match(helpOut, /--dir <path>/);

        let errOut = "";
        const badCode = await runHealthCli(["--clear"], { stdout: { write: () => {} }, stderr: { write: (s) => { errOut += s; } } });
        assert.equal(badCode, 2);
        assert.match(errOut, /plexer build --no-reuse/);
        assert.equal(errOut.includes("plexer build --force"), false);
    });

    it("wires --depth in map, --refresh/--no-refresh in dossier & status, and --lsp + confidenceTiers in blast --diff/--file", async () => {
        const repo = makeTempDir("plexer-cli-wiring-");
        try {
            initGitRepo(repo);
            mkdirSync(join(repo, "src", "alpha", "deep"), { recursive: true });
            mkdirSync(join(repo, "src", "beta", "deep"), { recursive: true });
            writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "cli-wiring", type: "module" }), "utf8");
            writeFileSync(join(repo, "src", "alpha", "deep", "core.js"), "export function computeRate(v) { return v * 2; }\n", "utf8");
            writeFileSync(join(repo, "src", "beta", "deep", "caller.js"), "import { computeRate } from '../../alpha/deep/core.js';\nexport function runRate() { return computeRate(5); }\n", "utf8");
            gitCommitAll(repo, "init");

            await buildGraph(repo, { graphOnly: true });

            // map --depth 1 vs --depth 2
            const mapD1 = await captureRunCli(["map", "--depth", "1", "--json"], repo);
            assert.equal(mapD1.exitCode, 0, mapD1.stderr);
            const m1 = JSON.parse(mapD1.stdout);
            assert.equal(m1.depth, 1);
            assert.ok(m1.dirs.every((d) => !d.path.includes("/")), `depth 1 paths must have 1 segment: ${JSON.stringify(m1.dirs.map((d) => d.path))}`);

            const mapD2 = await captureRunCli(["map", "--depth", "2", "--json"], repo);
            assert.equal(mapD2.exitCode, 0, mapD2.stderr);
            const m2 = JSON.parse(mapD2.stdout);
            assert.equal(m2.depth, 2);
            assert.ok(m2.dirs.some((d) => d.path === "src/alpha") && m2.dirs.some((d) => d.path === "src/beta"));

            // Edit core.js and add a new file to test blast --diff / --file + LSP + confidence tiers and status/dossier refresh
            writeFileSync(join(repo, "src", "alpha", "deep", "core.js"), "export function computeRate(v) { return v * 3; }\n", "utf8");

            // Mock LSP pool returning an extra reference in src/beta/deep/caller.js
            const mockLspPool = {
                getOrStart: async () => ({
                    isReady: () => true,
                    references: async () => [{ uri: `file://${join(repo, "src", "beta", "deep", "caller.js")}`, range: { start: { line: 1, character: 35 } } }],
                    implementations: async () => [],
                }),
                shutdownAll: async () => {},
            };

            const blastDiff = await captureRunCli(["blast", "--diff", "--lsp"], repo, { lspPool: mockLspPool });
            assert.equal(blastDiff.exitCode, 0, blastDiff.stderr);
            assert.match(blastDiff.stdout, /WILL BREAK|LIKELY/, `blast --diff must render confidence tiers:\n${blastDiff.stdout}`);

            const blastFile = await captureRunCli(["blast", "--file", "src/alpha/deep/core.js", "--lsp", "--json"], repo, { lspPool: mockLspPool });
            assert.equal(blastFile.exitCode, 0, blastFile.stderr);
            const blastFileJson = JSON.parse(blastFile.stdout);
            assert.ok(blastFileJson.confidenceTiers && blastFileJson.confidenceTiers.counts, "blast --file must include confidenceTiers");

            // status/dossier --no-refresh vs --refresh
            const beforeStatus = JSON.parse((await captureRunCli(["status", "--no-refresh", "--json"], repo)).stdout);
            writeFileSync(join(repo, "src", "beta", "deep", "added.js"), "export function newlyAddedFn() { return 42; }\n", "utf8");

            const noRefreshStatus = JSON.parse((await captureRunCli(["status", "--no-refresh", "--json"], repo)).stdout);
            assert.equal(noRefreshStatus.counts.codeFiles, beforeStatus.counts.codeFiles, "status --no-refresh must not re-index");

            const refreshedStatus = JSON.parse((await captureRunCli(["status", "--refresh", "--json"], repo)).stdout);
            assert.equal(refreshedStatus.counts.codeFiles, beforeStatus.counts.codeFiles + 1, "status --refresh must refresh index");

            const dossierNoRef = await captureRunCli(["dossier", "--no-refresh", "--json"], repo);
            assert.equal(dossierNoRef.exitCode, 0, dossierNoRef.stderr);
            const dossierRef = await captureRunCli(["dossier", "--refresh", "--json"], repo);
            assert.equal(dossierRef.exitCode, 0, dossierRef.stderr);
            assert.ok(JSON.parse(dossierRef.stdout).files >= refreshedStatus.counts.codeFiles);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("checks SQLite store (not legacy .graph/) in plexer viz without false missing-graph warning", async () => {
        const repo = makeTempDir("plexer-viz-sqlite-");
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "app.js"), "export function main() { return 1; }\n", "utf8");
            await buildGraph(repo, { graphOnly: true });
            assert.equal(existsSync(join(repo, "plexer", ".graph")), false);
            assert.equal(existsSync(join(repo, "plexer", ".cache", "index.sqlite")), true);

            // Verify admin.js uses sqliteHasGraph rather than failing on absent .graph/
            const adminSrc = readFileSync(join(REPO_ROOT, "src", "cli", "commands", "admin.js"), "utf8");
            assert.match(adminSrc, /sqliteHasGraph\(contextDir\)/);
            assert.equal(adminSrc.includes('[...allHostIds(), "claude"]'), false);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe("Rules, host instructions, setup/retract shim wiring, docs, packaging, and CI/bench hygiene", () => {
    it("keeps rules/AGENTS.md synced, fixes pack syntax, and omits hook phrases on hookless hosts", () => {
        const agentsMd = readFileSync(join(REPO_ROOT, "rules", "AGENTS.md"), "utf8").trim();
        assert.equal(agentsMd, antigravityPluginRules().trim());
        assert.match(agentsMd, /Trace & After Edits/);
        assert.match(agentsMd, /plexer pack <sym>` or `plexer pack --for-bug "<symptom>"`/);
        assert.equal(agentsMd.includes("plexer pack <sym> [--for-bug]"), false);

        for (const [label, text] of [
            ["canonicalCoreRules()", canonicalCoreRules()],
            ["instructionBody()", instructionBody()],
            ["windsurfRule()", windsurfRule()],
            ["kiroSteering()", kiroSteering()],
        ]) {
            assert.equal(text.includes("Use Turn-0 `[plexer]` context first"), false, `${label} must omit Turn-0 hook phrase`);
            assert.equal(text.includes("Check `[plexer]` impact/drift first"), false, `${label} must omit impact/drift hook phrase`);
            assert.match(text, /plexer pack <sym>` or `plexer pack --for-bug "<symptom>"`/);
        }
    });

    it("wires POSIX bin/plexer symlink and native shim in setup.js and cleans both in retract.js", { skip: process.platform === 'win32' && 'POSIX only' }, () => {

        const home = makeTempDir("plexer-shim-setup-home-");
        const repo = makeTempDir("plexer-shim-setup-repo-");
        try {
            const targets = globalSetupTargets({ home, bin: true, skills: false, hooks: false, mcp: false });
            assert.ok(targets.some((t) => t.id === "plexer-shim"), "globalSetupTargets must include plexer-shim");
            assert.ok(targets.some((t) => t.id === "plexer-shim-sha256"), "globalSetupTargets must include plexer-shim-sha256");

            const binDir = join(home, ".local", "bin");
            runGlobalSetup({ home, binDir, bin: true, skills: false, hooks: false, mcp: false, pkgRoot: REPO_ROOT });
            const linkTarget = readlinkSync(join(binDir, "plexer"));
            assert.equal(linkTarget, join(REPO_ROOT, "bin", "plexer"), "POSIX global setup must symlink to bin/plexer wrapper");

            const shimPath = resolveShimPath({ home });
            mkdirSync(join(home, ".cache", "plexer", "bin"), { recursive: true });
            if (!existsSync(shimPath)) writeFileSync(shimPath, "stub", "utf8");
            if (!existsSync(`${shimPath}.sha256`)) writeFileSync(`${shimPath}.sha256`, "deadbeef\n", "utf8");

            runRetract(repo, { home, apply: true });
            assert.equal(existsSync(join(binDir, "plexer")), false);
            assert.equal(existsSync(shimPath), false, "retract must remove plexer-shim");
            assert.equal(existsSync(`${shimPath}.sha256`), false, "retract must remove plexer-shim.sha256");
        } finally {
            rmSync(home, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("keeps SKILL.md, README.md, MIGRATION-v3.md, package.json, release.yml, and bench duplicates clean", () => {
        const skillMd = readFileSync(join(REPO_ROOT, "SKILL.md"), "utf8");
        assert.match(skillMd, /plexer pack <file:sym \| --for-bug <symptom> \| --for-edit <target> \| --query <q>> \[--budget <bytes>\]/);

        const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
        assert.match(readme, /\*\*Claude Code\*\* \| Skill \+ hooks \|/);

        const mig = readFileSync(join(REPO_ROOT, "MIGRATION-v3.md"), "utf8");
        assert.match(mig, /@plexer\/cli@4\.0\.0/);
        assert.equal(mig.includes("layout-worker.js"), false);

        const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
        assert.equal(pkg.files.includes("assets"), false);
        assert.equal(pkg.files.includes("assets/logo.svg"), true);
        assert.equal(pkg.exports["./package.json"], "./package.json");

        const releaseYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
        assert.match(releaseYml, /npm run eval:zero/);

        assert.equal(existsSync(join(REPO_ROOT, "bench", "chart-small.svg")), false);
        for (const name of [
            "results-v3-frontier-a-high.json",
            "results-v3-frontier-c-high.json",
            "results-v3-orch-frontier-a-c-high.json",
            "results-drift-frontier-a-high.json",
            "results-drift-frontier-c-high.json",
            "results-drift-orch-frontier-a-c-high.json",
        ]) {
            assert.equal(existsSync(join(REPO_ROOT, "bench", "archive", "v3.4", name)), false, `duplicate archive/${name} should be removed`);
            assert.equal(existsSync(join(REPO_ROOT, "bench", "v3", name)), true, `canonical bench/v3/${name} must remain`);
        }
    });
});
