import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { readSpans } from "../../src/ask/read-spans.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { applyPlexerPatch } from "../../src/edit/patch.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { buildNativeShim, detectCompiler } from "../../src/util/shim.js";
import { lineAnchorHash } from "../../src/util/spans.js";
import { captureRunCli } from "../helpers/cli.js";
import { makeShortSocketDir, makeTempDir, withEnv } from "../helpers/surface-helpers.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const PLEXER_BIN = join(ROOT, "bin", "plexer");
const PLEXER_JS = join(ROOT, "bin", "plexer.js");
const skipShim = process.platform === "win32" || !detectCompiler() ? "needs a C compiler" : false;

function runProcess(cmd, args, { cwd, env, input = "" }) {
    return new Promise((done, fail) => {
        const child = spawn(cmd, args, { cwd, env });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => {
            stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
            stderr += chunk;
        });
        child.on("error", fail);
        child.stdin.on("error", () => {});
        child.on("close", (status) => done({ status, stdout, stderr }));
        child.stdin.end(input);
    });
}

function makeLargeModule(prefix, count) {
    const lines = [];
    for (let i = 1; i <= count; i++) {
        lines.push(`export function ${prefix}Handler${i}(input) {`);
        lines.push(`    const label = "${prefix}_step_${i}_payload_padding_for_byte_budget_verification";`);
        lines.push(`    return { id: ${i}, label, value: Number(input) + ${i} };`);
        lines.push("}");
    }
    return `${lines.join("\n")}\n`;
}

function makeSingleLongFunction(prefix, linesCount) {
    const lines = [`export function ${prefix}Pipeline(input) {`, "    let total = Number(input) || 0;"];
    for (let i = 1; i <= linesCount; i++) {
        lines.push(`    total += "${prefix}_step_${i}_payload_padding_for_pipe_cap_budget_check".length + ${i};`);
    }
    lines.push("    return total;");
    lines.push("}");
    return `${lines.join("\n")}\n`;
}

describe("Wave 6A Track 1B: AGY pipe-cap, daemon forwarding & Codex exec parity", () => {
    it("plexerd.js shellPostTool regex includes exec for Codex parity", () => {
        const src = readFileSync(join(ROOT, "src", "daemon", "plexerd.js"), "utf8");
        const block = /const shellPostTool =([\s\S]*?);/.exec(src);
        assert.ok(block, "expected shellPostTool definition in src/daemon/plexerd.js");
        const reMatch = /\/\^([^/]+)\$\/i/.exec(block[1]);
        assert.ok(reMatch, "expected shell tool regex inside shellPostTool");
        const regex = new RegExp(`^${reMatch[1]}$`, "i");
        for (const name of ["exec", "exec_command", "run_command", "Bash", "shell", "local_shell"]) {
            assert.equal(regex.test(name), true, `expected shellPostTool regex to match ${name}`);
        }
    });

    it("keeps AGY batch output <= 9600 B across >= 2 reads via both Node client and C shim while non-AGY scales", async (t) => {
        const repo = makeTempDir(t, "w6a-pipe-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "alpha.js"), makeSingleLongFunction("alpha", 110), "utf8");
        writeFileSync(join(repo, "src", "beta.js"), makeSingleLongFunction("beta", 110), "utf8");
        writeFileSync(join(repo, "src", "gamma.js"), makeSingleLongFunction("gamma", 110), "utf8");
        await buildGraph(repo, { graphOnly: true });

        // 1. In-process verification: antigravityPipeCap stays active for >=2 reads and --full
        const batchCmd = "read src/alpha.js:L1-L110 ;; read src/beta.js:L1-L110 ;; read src/gamma.js:L1-L110";
        const agyInProc = await captureRunCli(["batch", batchCmd], repo, { antigravityPipeCap: true });
        assert.equal(agyInProc.exitCode, 0, agyInProc.stderr);
        assert.ok(
            Buffer.byteLength(agyInProc.stdout, "utf8") <= 9600,
            `expected AGY 3-read batch <= 9600 B, got ${Buffer.byteLength(agyInProc.stdout, "utf8")}`,
        );

        const agyFullInProc = await captureRunCli(["batch", "--full", batchCmd], repo, { antigravityPipeCap: true });
        assert.equal(agyFullInProc.exitCode, 0, agyFullInProc.stderr);
        assert.ok(
            Buffer.byteLength(agyFullInProc.stdout, "utf8") <= 9600,
            `expected AGY --full 3-read batch <= 9600 B, got ${Buffer.byteLength(agyFullInProc.stdout, "utf8")}`,
        );

        // Non-AGY multi-read batch still scales above 9.5 KB
        const nonAgyInProc = await captureRunCli(["batch", batchCmd], repo, { antigravityPipeCap: false });
        assert.equal(nonAgyInProc.exitCode, 0, nonAgyInProc.stderr);
        assert.ok(
            Buffer.byteLength(nonAgyInProc.stdout, "utf8") > 9600,
            `expected non-AGY 3-read batch > 9600 B, got ${Buffer.byteLength(nonAgyInProc.stdout, "utf8")}`,
        );

        // 2. Live daemon verification: Node client (bin/plexer.js) AND C shim forward ANTIGRAVITY_AGENT
        const sockDir = makeShortSocketDir(t, "w6a-d-");
        const socketPath = join(sockDir, "d.sock");
        const daemon = await startDaemon({ socketPath, inProcessRefresh: true });
        t.after(async () => {
            await daemon.close();
            closeSqliteStores();
        });

        const baseEnv = {
            ...process.env,
            XDG_CACHE_HOME: sockDir,
            PLEXER_NO_DAEMON: "0",
            PLEXER_DAEMON_SOCK: socketPath,
        };
        delete baseEnv.ANTIGRAVITY_AGENT;
        delete baseEnv.PLEXER_COMPACT_HASHES;

        const nodeAgy = await runProcess(process.execPath, [PLEXER_JS, "batch", batchCmd], {
            cwd: repo,
            env: { ...baseEnv, ANTIGRAVITY_AGENT: "1", PLEXER_SESSION_ID: "w6a-pipe-node-agy" },
        });
        assert.equal(nodeAgy.status, 0, nodeAgy.stderr);
        const nodeAgyBytes = Buffer.byteLength(nodeAgy.stdout, "utf8");
        assert.ok(nodeAgyBytes > 200 && nodeAgyBytes <= 9600, `Node daemon AGY batch: ${nodeAgyBytes} B`);

        const nodeNonAgy = await runProcess(process.execPath, [PLEXER_JS, "batch", batchCmd], {
            cwd: repo,
            env: { ...baseEnv, PLEXER_SESSION_ID: "w6a-pipe-node-nonagy" },
        });
        assert.equal(nodeNonAgy.status, 0, nodeNonAgy.stderr);
        assert.ok(
            Buffer.byteLength(nodeNonAgy.stdout, "utf8") > 9600,
            `expected Node daemon non-AGY batch > 9600 B, got ${Buffer.byteLength(nodeNonAgy.stdout, "utf8")}`,
        );

        if (!skipShim) {
            const built = buildNativeShim({ pkgRoot: ROOT, xdgCacheHome: sockDir });
            assert.equal(built.ok, true, built.reason);
            const shimAgy = await runProcess("sh", [PLEXER_BIN, "batch", batchCmd], {
                cwd: repo,
                env: { ...baseEnv, ANTIGRAVITY_AGENT: "1", PLEXER_SESSION_ID: "w6a-pipe-shim-agy" },
            });
            assert.equal(shimAgy.status, 0, shimAgy.stderr);
            const shimAgyBytes = Buffer.byteLength(shimAgy.stdout, "utf8");
            assert.ok(shimAgyBytes > 200 && shimAgyBytes <= 9600, `C shim daemon AGY batch: ${shimAgyBytes} B`);

            const shimAgyPrefix = await runProcess("sh", [PLEXER_BIN, "batch", batchCmd], {
                cwd: repo,
                env: { ...baseEnv, AGY_PIPE_CAP: "1", PLEXER_SESSION_ID: "w6a-pipe-shim-prefix" },
            });
            assert.equal(shimAgyPrefix.status, 0, shimAgyPrefix.stderr);
            const shimPrefixBytes = Buffer.byteLength(shimAgyPrefix.stdout, "utf8");
            assert.ok(shimPrefixBytes > 200 && shimPrefixBytes <= 9600, `C shim AGY_* batch: ${shimPrefixBytes} B`);
        }
    });

    it("caps standalone AGY plexer grep output <= 9600 B while preserving --full, --json, explicit --max-bytes, and non-AGY", async (t) => {
        const repo = makeTempDir(t, "w6b-agy-grep-");
        mkdirSync(join(repo, "src"), { recursive: true });
        // Wide context (-C 25) across 8 spaced hits in one symbol produces >16 KB without an explicit byte cap.
        const lines = ["export function giantMatcher(input) {"];
        for (let i = 0; i < 8; i++) {
            lines.push(`    const hit_${i} = "AGY_GREP_PIPE_MARKER_${i}_${"x".repeat(48)}";`);
            for (let j = 0; j < 26; j++) {
                lines.push(`    const pad_${i}_${j} = "padding_context_line_${i}_${j}_${"y".repeat(48)}";`);
            }
        }
        lines.push("    return input;", "}", "");
        writeFileSync(join(repo, "src", "big.js"), lines.join("\n"), "utf8");
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        // Non-AGY standalone grep is untouched (> 9600 B)
        const nonAgy = await captureRunCli(["grep", "-C", "25", "AGY_GREP_PIPE_MARKER"], repo, {
            antigravityPipeCap: false,
        });
        assert.equal(nonAgy.exitCode, 0, nonAgy.stderr);
        assert.ok(
            Buffer.byteLength(nonAgy.stdout, "utf8") > 9600,
            `expected non-AGY grep > 9600 B, got ${Buffer.byteLength(nonAgy.stdout, "utf8")}`,
        );

        // Standalone AGY grep is cleanly capped <= 9600 B
        const agyStandalone = await captureRunCli(["grep", "-C", "25", "AGY_GREP_PIPE_MARKER"], repo, {
            antigravityPipeCap: true,
        });
        assert.equal(agyStandalone.exitCode, 0, agyStandalone.stderr);
        const agyBytes = Buffer.byteLength(agyStandalone.stdout, "utf8");
        assert.ok(agyBytes > 200 && agyBytes <= 9600, `expected AGY standalone grep <= 9600 B, got ${agyBytes}`);
        assert.match(agyStandalone.stdout, /… \[truncated\]/);

        // Standalone AGY grep with post-filtered --glob is also cleanly capped <= 9600 B
        const agyGlob = await captureRunCli(
            ["grep", "-C", "25", "--glob", "!*.test.js", "AGY_GREP_PIPE_MARKER"],
            repo,
            { antigravityPipeCap: true },
        );
        assert.equal(agyGlob.exitCode, 0, agyGlob.stderr);
        const agyGlobBytes = Buffer.byteLength(agyGlob.stdout, "utf8");
        assert.ok(agyGlobBytes > 200 && agyGlobBytes <= 9600, `expected AGY glob grep <= 9600 B, got ${agyGlobBytes}`);

        // --full bypasses the standalone AGY pipe cap
        const agyFull = await captureRunCli(["grep", "-C", "25", "--full", "AGY_GREP_PIPE_MARKER"], repo, {
            antigravityPipeCap: true,
        });
        assert.equal(agyFull.exitCode, 0, agyFull.stderr);
        assert.ok(
            Buffer.byteLength(agyFull.stdout, "utf8") > 9600,
            `expected AGY grep --full > 9600 B, got ${Buffer.byteLength(agyFull.stdout, "utf8")}`,
        );

        // --json bypasses the standalone AGY pipe cap and emits valid JSON
        const agyJson = await captureRunCli(["grep", "-C", "25", "--json", "AGY_GREP_PIPE_MARKER"], repo, {
            antigravityPipeCap: true,
        });
        assert.equal(agyJson.exitCode, 0, agyJson.stderr);
        assert.ok(Buffer.byteLength(agyJson.stdout, "utf8") > 9600);
        const parsed = JSON.parse(agyJson.stdout);
        assert.equal(parsed.totalHits, 8);

        // Explicit --max-bytes overrides the standalone AGY pipe cap (both larger and smaller)
        const agyExplicitLarge = await captureRunCli(
            ["grep", "-C", "25", "--max-bytes", "14000", "AGY_GREP_PIPE_MARKER"],
            repo,
            { antigravityPipeCap: true },
        );
        assert.equal(agyExplicitLarge.exitCode, 0, agyExplicitLarge.stderr);
        const largeBytes = Buffer.byteLength(agyExplicitLarge.stdout, "utf8");
        assert.ok(largeBytes > 9600 && largeBytes <= 14000, `expected explicit --max-bytes 14000, got ${largeBytes}`);

        const agyExplicitSmall = await captureRunCli(
            ["grep", "-C", "25", "--max-bytes", "600", "AGY_GREP_PIPE_MARKER"],
            repo,
            { antigravityPipeCap: true },
        );
        assert.equal(agyExplicitSmall.exitCode, 0, agyExplicitSmall.stderr);
        assert.ok(Buffer.byteLength(agyExplicitSmall.stdout, "utf8") <= 600);

        // Consecutive captured calls keep stdio bridge intact (regression: captureExternalStdout must not clobber process.stdout.write)
        const agySecond = await captureRunCli(["grep", "-C", "25", "AGY_GREP_PIPE_MARKER"], repo, {
            antigravityPipeCap: true,
        });
        assert.equal(agySecond.exitCode, 0, agySecond.stderr);
        assert.equal(agySecond.stdout, agyStandalone.stdout);
    });
});

describe("Wave 6A Track 1B: Universal CLI flags, transparent aliases & Rust impl lookup", () => {
    it("supports --max-bytes and --max-lines across callers, blast, explore, read, and grep", async (t) => {
        const repo = makeTempDir(t, "w6a-flags-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "ledger.js"),
            [
                "export function settleBalance(amount, fee) {",
                "    const net = amount - fee;",
                "    const normalized = Math.round(net * 100) / 100;",
                "    return normalized;",
                "}",
                makeLargeModule("ledger", 20),
            ].join("\n"),
            "utf8",
        );
        for (let i = 1; i <= 12; i++) {
            writeFileSync(
                join(repo, "src", `worker${i}.js`),
                [
                    'import { settleBalance } from "./ledger.js";',
                    `export function runWorker${i}(n) {`,
                    `    return settleBalance(n + ${i}, ${i});`,
                    "}",
                ].join("\n"),
                "utf8",
            );
        }
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        // callers
        const callersLines = await captureRunCli(["callers", "settleBalance", "--max-lines", "4"], repo);
        assert.equal(callersLines.exitCode, 0, callersLines.stderr);
        assert.ok(callersLines.stdout.trim().split("\n").length <= 5, callersLines.stdout);
        const callersBytes = await captureRunCli(["callers", "settleBalance", "--max-bytes", "220"], repo);
        assert.equal(callersBytes.exitCode, 0, callersBytes.stderr);
        assert.ok(Buffer.byteLength(callersBytes.stdout, "utf8") <= 280, callersBytes.stdout);

        // blast
        const blastLines = await captureRunCli(["blast", "src/ledger.js", "--max-lines", "4"], repo);
        assert.equal(blastLines.exitCode, 0, blastLines.stderr);
        assert.ok(blastLines.stdout.trim().split("\n").length <= 5, blastLines.stdout);
        const blastBytes = await captureRunCli(["blast", "src/ledger.js", "--max-bytes", "220"], repo);
        assert.equal(blastBytes.exitCode, 0, blastBytes.stderr);
        assert.ok(Buffer.byteLength(blastBytes.stdout, "utf8") <= 280, blastBytes.stdout);

        // explore
        const exploreLines = await captureRunCli(["explore", "settleBalance", "--max-lines", "6"], repo);
        assert.equal(exploreLines.exitCode, 0, exploreLines.stderr);
        assert.ok(exploreLines.stdout.trim().split("\n").length <= 8, exploreLines.stdout);
        const exploreBytes = await captureRunCli(["explore", "settleBalance", "--max-bytes", "320"], repo);
        assert.equal(exploreBytes.exitCode, 0, exploreBytes.stderr);
        assert.ok(Buffer.byteLength(exploreBytes.stdout, "utf8") <= 420, exploreBytes.stdout);

        // read
        const readLines = await captureRunCli(["read", "src/ledger.js:L1-L80", "--max-lines", "6"], repo);
        assert.equal(readLines.exitCode, 0, readLines.stderr);
        assert.match(readLines.stdout, /src\/ledger\.js:L1-L6\b/, readLines.stdout);
        assert.ok(readLines.stdout.trim().split("\n").length <= 9, readLines.stdout);
        const readBytes = await captureRunCli(["read", "src/ledger.js:L1-L80", "--max-bytes", "300"], repo);
        assert.equal(readBytes.exitCode, 0, readBytes.stderr);
        assert.ok(Buffer.byteLength(readBytes.stdout, "utf8") <= 380, readBytes.stdout);

        // grep
        const grepFull = await captureRunCli(["grep", "settleBalance"], repo);
        assert.equal(grepFull.exitCode, 0, grepFull.stderr);
        const grepLines = await captureRunCli(["grep", "settleBalance", "--max-lines", "4"], repo);
        assert.equal(grepLines.exitCode, 0, grepLines.stderr);
        assert.ok(grepLines.stdout.length < grepFull.stdout.length, grepLines.stdout);
        const grepCodeLines = grepLines.stdout.split("\n").filter((l) => /^\s+\d+:/.test(l));
        assert.ok(grepCodeLines.length <= 4, grepLines.stdout);
        const grepBytes = await captureRunCli(["grep", "settleBalance", "--max-bytes", "260"], repo);
        assert.equal(grepBytes.exitCode, 0, grepBytes.stderr);
        assert.ok(Buffer.byteLength(grepBytes.stdout, "utf8") <= 340, grepBytes.stdout);
    });

    it("transparently aliases skeleton and search (standalone and inside batch) with --path and --glob", async (t) => {
        const repo = makeTempDir(t, "w6a-alias-");
        mkdirSync(join(repo, "src", "core"), { recursive: true });
        mkdirSync(join(repo, "src", "extra"), { recursive: true });
        writeFileSync(
            join(repo, "src", "core", "vault.js"),
            ["export function sealVault(secret) {", "    const token = `v1_${secret}`;", "    return token;", "}"].join(
                "\n",
            ),
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "core", "vault.test.js"),
            'import { sealVault } from "./vault.js";\nexport const testVal = sealVault("demo");\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "extra", "notes.ts"),
            'export const vaultNote = "sealVault reference";\n',
            "utf8",
        );
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        // Standalone skeleton
        const skel = await captureRunCli(["skeleton", "src/core/vault.js"], repo);
        assert.equal(skel.exitCode, 0, skel.stderr);
        assert.match(skel.stdout, /sealVault/);
        assert.doesNotMatch(skel.stdout, /v1_\$\{secret\}/);

        // Batch skeleton (both space syntax and colon shorthand)
        const batchSkel = await captureRunCli(
            ["batch", "skeleton src/core/vault.js ;; skeleton:src/extra/notes.ts"],
            repo,
        );
        assert.equal(batchSkel.exitCode, 0, batchSkel.stderr);
        assert.match(batchSkel.stdout, /sealVault/);
        assert.match(batchSkel.stdout, /vaultNote/);
        assert.doesNotMatch(batchSkel.stdout, /v1_\$\{secret\}/);

        // Standalone search with --path and --glob
        const searchPath = await captureRunCli(["search", "sealVault", "--path", "src/extra"], repo);
        assert.equal(searchPath.exitCode, 0, searchPath.stderr);
        assert.match(searchPath.stdout, /notes\.ts/);
        assert.doesNotMatch(searchPath.stdout, /vault\.js/);

        const searchGlob = await captureRunCli(["search", "sealVault", "--glob", "*.js", "--glob", "!*.test.js"], repo);
        assert.equal(searchGlob.exitCode, 0, searchGlob.stderr);
        assert.match(searchGlob.stdout, /vault\.js/);
        assert.doesNotMatch(searchGlob.stdout, /vault\.test\.js/);
        assert.doesNotMatch(searchGlob.stdout, /notes\.ts/);

        const searchBrace = await captureRunCli(["search", "sealVault", "-g", "*.{ts}"], repo);
        assert.equal(searchBrace.exitCode, 0, searchBrace.stderr);
        assert.match(searchBrace.stdout, /notes\.ts/);
        assert.doesNotMatch(searchBrace.stdout, /vault\.js/);

        // --ext + --glob must intersect (NOT union)
        const extGlobMismatch = await captureRunCli(["grep", "sealVault", "--ext", ".js", "--glob", "*.ts"], repo);
        assert.equal(extGlobMismatch.exitCode, 0);
        assert.equal(extGlobMismatch.stdout.trim(), "", "disjoint --ext .js and --glob *.ts must yield 0 hits");

        const extGlobMatch = await captureRunCli(["grep", "sealVault", "--ext", ".js", "--glob", "!*.test.js"], repo);
        assert.equal(extGlobMatch.exitCode, 0, extGlobMatch.stderr);
        assert.match(extGlobMatch.stdout, /vault\.js/);
        assert.doesNotMatch(extGlobMatch.stdout, /vault\.test\.js/);
        assert.doesNotMatch(extGlobMatch.stdout, /notes\.ts/);

        // Multi-file read honors tight explicit --max-bytes strictly
        const multiReadBytes = await captureRunCli(
            ["read", "src/core/vault.js", "src/core/vault.test.js", "src/extra/notes.ts", "--max-bytes", "220"],
            repo,
        );
        assert.equal(multiReadBytes.exitCode, 0, multiReadBytes.stderr);
        assert.ok(
            Buffer.byteLength(multiReadBytes.stdout, "utf8") <= 220,
            `expected multi-file read <= 220 B, got ${Buffer.byteLength(multiReadBytes.stdout, "utf8")}`,
        );

        // Batch search
        const batchSearch = await captureRunCli(["batch", "search sealVault --path src/extra"], repo);
        assert.equal(batchSearch.exitCode, 0, batchSearch.stderr);
        assert.match(batchSearch.stdout, /notes\.ts/);
    });

    it("resolves Rust impl methods via Type.method, Type::method, Trait.method, generics, and fallback scan", async (t) => {
        const repo = makeTempDir(t, "w6a-rust-impl-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "broker.rs"),
            [
                "pub struct OrderBook<T> {",
                "    pub items: Vec<T>,",
                "}",
                "",
                "impl<T> OrderBook<T> {",
                "    pub fn new() -> Self {",
                "        Self { items: Vec::new() }",
                "    }",
                "",
                "    pub async fn dispatch_order(&mut self, item: T) -> usize {",
                "        self.items.push(item);",
                "        self.items.len()",
                "    }",
                "}",
                "",
                "pub trait Auditable {",
                "    fn audit_digest(&self) -> usize;",
                "}",
                "",
                "impl<T> Auditable for OrderBook<T> {",
                "    fn audit_digest(&self) -> usize {",
                "        self.items.len() * 7",
                "    }",
                "}",
                "",
                "impl<T> From<Vec<T>> for Box<OrderBook<T>> {",
                "    fn from(items: Vec<T>) -> Self {",
                "        Box::new(OrderBook { items })",
                "    }",
                "}",
                "",
                "pub struct RawHolder(u32);",
                "impl RawHolder {",
                "    pub unsafe fn raw_ptr(&self) -> *const u32 {",
                "        &raw const self.0",
                "    }",
                "}",
            ].join("\n"),
            "utf8",
        );
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        for (const [spec, expected] of [
            ["src/broker.rs:OrderBook.dispatch_order", /pub async fn dispatch_order/],
            ["src/broker.rs:OrderBook::dispatch_order", /pub async fn dispatch_order/],
            ["src/broker.rs:OrderBook<T>::dispatch_order", /pub async fn dispatch_order/],
            ["src/broker.rs:dispatch_order", /pub async fn dispatch_order/],
            ["src/broker.rs:OrderBook.audit_digest", /fn audit_digest/],
            ["src/broker.rs:Auditable.audit_digest", /fn audit_digest/],
            ["src/broker.rs:OrderBook.from", /fn from\(items: Vec<T>\)/],
            ["src/broker.rs:RawHolder.raw_ptr", /pub unsafe fn raw_ptr/],
        ]) {
            const res = await captureRunCli(["read", spec], repo);
            assert.equal(res.exitCode, 0, `${spec}: ${res.stderr}`);
            assert.match(res.stdout, expected, `spec ${spec} output:\n${res.stdout}`);
        }

        // Regression: Rust char literals ('"', b'"', '}') and raw strings (r#"}"#) must not corrupt brace depth
        writeFileSync(
            join(repo, "src", "lex.rs"),
            [
                "pub struct Lexer<'a> { pub src: &'a str }",
                "impl<'a> Lexer<'a> {",
                "    pub unsafe fn quote_token(&self) -> (char, u8, &'static str) {",
                "        let q = '\"';",
                "        let bq = b'\"';",
                '        let raw = r#"}"#;',
                "        let _p = &raw const self.src;",
                "        (q, bq, raw)",
                "    }",
                "    pub fn run(&self) -> usize {",
                "        101",
                "    }",
                "}",
                "pub struct Other;",
                "impl Other {",
                "    pub fn run(&self) -> usize {",
                "        202",
                "    }",
                "}",
            ].join("\n"),
            "utf8",
        );
        const lexRun = await captureRunCli(["read", "src/lex.rs:Lexer.run"], repo);
        assert.equal(lexRun.exitCode, 0, lexRun.stderr);
        assert.match(lexRun.stdout, /101/, `expected Lexer.run (101), got:\n${lexRun.stdout}`);
        assert.doesNotMatch(lexRun.stdout, /202/, `must not confuse Lexer.run with Other.run:\n${lexRun.stdout}`);
    });
});

describe("Wave 6A Track 1B: Opt-in PLEXER_COMPACT_HASHES ablation hook (OFF by default)", () => {
    it("is 100% hash-free by default, preserves --hashes, and emits patch-compatible 2-char | hashes when enabled", async (t) => {
        const repo = makeTempDir(t, "w6a-hashes-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "calc.js"),
            ["export function triple(n) {", "    const scaled = n * 3;", "    return scaled;", "}"].join("\n") + "\n",
            "utf8",
        );
        await buildGraph(repo, { graphOnly: true });
        t.after(() => closeSqliteStores());

        const h2 = lineAnchorHash("    const scaled = n * 3;");

        // 1. Default OFF: zero hashes in readSpans and CLI
        const defaultSpans = readSpans(repo, ["src/calc.js:L1-L4"]);
        assert.match(defaultSpans.blocks[0].code, /^2:     const scaled = n \* 3;$/m);
        assert.doesNotMatch(defaultSpans.blocks[0].code, /^2#[0-9a-f]{2}[|:]/m);

        const defaultCli = await captureRunCli(["read", "src/calc.js:L1-L4"], repo);
        assert.equal(defaultCli.exitCode, 0, defaultCli.stderr);
        assert.doesNotMatch(defaultCli.stdout, /^2#[0-9a-f]{2}[|:]/m);

        // 2. Explicit --hashes still emits legacy `n#xx: code`
        const legacyHashCli = await captureRunCli(["read", "--hashes", "src/calc.js:L1-L4"], repo);
        assert.equal(legacyHashCli.exitCode, 0, legacyHashCli.stderr);
        assert.match(legacyHashCli.stdout, new RegExp(`^2#${h2}:     const scaled = n \\* 3;$`, "m"));

        // 3. Opt-in PLEXER_COMPACT_HASHES=1 emits `n#xx| code` in readSpans, read, and batch
        await withEnv({ PLEXER_COMPACT_HASHES: "1" }, async () => {
            const compactSpans = readSpans(repo, ["src/calc.js:L1-L4"]);
            assert.match(compactSpans.blocks[0].code, new RegExp(`^2#${h2}\\|     const scaled = n \\* 3;$`, "m"));

            const compactCli = await captureRunCli(["read", "src/calc.js:L1-L4"], repo);
            assert.equal(compactCli.exitCode, 0, compactCli.stderr);
            assert.match(compactCli.stdout, new RegExp(`^2#${h2}\\|     const scaled = n \\* 3;$`, "m"));

            const compactBatch = await captureRunCli(["batch", "read src/calc.js:L1-L4"], repo);
            assert.equal(compactBatch.exitCode, 0, compactBatch.stderr);
            assert.match(compactBatch.stdout, new RegExp(`^2#${h2}\\|     const scaled = n \\* 3;$`, "m"));

            // Extract anchor from compact line and verify plexer patch accepts it
            const lineMatch = /^2#([0-9a-f]{2})\|/m.exec(compactCli.stdout);
            assert.ok(lineMatch, compactCli.stdout);
            const patchRes = await applyPlexerPatch(repo, `src/calc.js:L2#${lineMatch[1]}`, {
                body: "    const scaled = n * 4;",
            });
            assert.equal(patchRes.ok, true, JSON.stringify(patchRes));
            assert.match(readFileSync(join(repo, "src", "calc.js"), "utf8"), /const scaled = n \* 4;/);
        });

        // 4. Daemon with global flag value named "read" (--session read) places --compact-hashes after real subcommand
        const sockDir = makeShortSocketDir(t, "w6a-ch-");
        const socketPath = join(sockDir, "d.sock");
        const daemon = await startDaemon({ socketPath, inProcessRefresh: true });
        t.after(async () => {
            await daemon.close();
            closeSqliteStores();
        });
        const daemonRes = await runProcess(
            process.execPath,
            [PLEXER_JS, "--session", "read", "read", "src/calc.js:L1-L4"],
            {
                cwd: repo,
                env: {
                    ...process.env,
                    XDG_CACHE_HOME: sockDir,
                    PLEXER_NO_DAEMON: "0",
                    PLEXER_DAEMON_SOCK: socketPath,
                    PLEXER_COMPACT_HASHES: "1",
                },
            },
        );
        assert.equal(daemonRes.status, 0, daemonRes.stderr);
        assert.match(daemonRes.stdout, /^2#[0-9a-f]{2}\|     const scaled = n \* 4;$/m, daemonRes.stdout);
    });
});
