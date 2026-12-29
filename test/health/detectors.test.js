import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
    detectEnvVarDrift,
    detectFloatingPromises,
    detectTestTrapsInFile,
    detectUnsafeSinksInFile,
    runFileHealthDetectorsCached,
    runGraphHealthDetectors,
} from "../../src/health/detectors.js";
import {
    createWorkingCapsuleStore,
    formatConflictWarning,
    isTestOrScratchPath,
} from "../../src/daemon/working-capsule.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

describe("detectors: rules", () => {
    const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

    describe("graph-powered health detectors (src/health/detectors.js)", () => {
        describe("detectFloatingPromises", () => {
            it("flags cross-file, same-file, directly-imported ambiguous, method, and Python floating async calls", () => {
                const graph = {
                    nodes: [
                        {
                            id: "src/worker.js#syncRemoteState",
                            kind: "function",
                            name: "syncRemoteState",
                            path: "src/worker.js",
                            sig: "export async function syncRemoteState(id)",
                            span: "L1-L3",
                        },
                        {
                            id: "src/worker.js#run",
                            kind: "function",
                            name: "run",
                            path: "src/worker.js",
                            sig: "export async function run()",
                            span: "L4-L6",
                        },
                        {
                            id: "src/worker.js#flushBatch",
                            kind: "function",
                            name: "flushBatch",
                            path: "src/worker.js",
                            span: "L7-L7",
                        },
                        {
                            id: "src/store.js#Store.persistRecord",
                            kind: "method",
                            name: "Store.persistRecord",
                            owner: "Store",
                            path: "src/store.js",
                            sig: "async persistRecord(rec)",
                            span: "L2-L4",
                        },
                        {
                            id: "src/py_worker.py#publish_event",
                            kind: "function",
                            name: "publish_event",
                            path: "src/py_worker.py",
                            span: "L1-L2",
                        },
                    ],
                    edges: [],
                };

                const fileContents = new Map([
                    [
                        "src/worker.js",
                        [
                            "export async function syncRemoteState(id) {",
                            "    return id;",
                            "}",
                            "export async function run() {",
                            "    return true;",
                            "}",
                            "export const flushBatch = async (items) => items.length;",
                            "function triggerLocal() {",
                            "    run();",
                            "    flushBatch([1, 2]);",
                            "}",
                        ].join("\n"),
                    ],
                    [
                        "src/app.js",
                        [
                            'import { syncRemoteState, run } from "./worker.js";',
                            "export function onEvent(store, rec) {",
                            "    syncRemoteState(rec.id);",
                            "    run();",
                            "    store.persistRecord(rec);",
                            "}",
                        ].join("\n"),
                    ],
                    [
                        "src/store.js",
                        [
                            "export class Store {",
                            "    async persistRecord(rec) {",
                            "        return rec;",
                            "    }",
                            "    save(rec) {",
                            "        this.persistRecord(rec);",
                            "    }",
                            "}",
                        ].join("\n"),
                    ],
                    [
                        "src/py_worker.py",
                        [
                            "async def publish_event(ev):",
                            "    return ev",
                            "",
                            "def fire(ev):",
                            "    publish_event(ev)",
                        ].join("\n"),
                    ],
                ]);

                const findings = detectFloatingPromises(graph, fileContents);
                const hits = findings.map((f) => `${f.file}:L${f.line}:${f.symbol}`);

                assert.ok(
                    hits.includes("src/worker.js:L9:run"),
                    `expected same-file async run() to be flagged, got: ${hits}`,
                );
                assert.ok(
                    hits.includes("src/worker.js:L10:flushBatch"),
                    `expected arrow async flushBatch() to be flagged, got: ${hits}`,
                );
                assert.ok(
                    hits.includes("src/app.js:L3:syncRemoteState"),
                    `expected cross-file syncRemoteState() to be flagged, got: ${hits}`,
                );
                assert.ok(
                    hits.includes("src/app.js:L4:run"),
                    `expected directly-imported ambiguous run() to be flagged, got: ${hits}`,
                );
                assert.ok(
                    hits.includes("src/app.js:L5:store.persistRecord"),
                    `expected uniquely async method store.persistRecord() to be flagged, got: ${hits}`,
                );
                assert.ok(
                    hits.includes("src/store.js:L6:this.persistRecord"),
                    `expected same-file this.persistRecord() to be flagged, got: ${hits}`,
                );
                assert.ok(
                    hits.includes("src/py_worker.py:L5:publish_event"),
                    `expected Python async def publish_event() to be flagged, got: ${hits}`,
                );

                for (const f of findings) {
                    assert.equal(f.rule, "floating_promise");
                    assert.equal(f.category, "slop_correctness");
                    assert.equal(f.severity, "high");
                }
            });

            it("produces zero false positives for awaited, returned, voided, chained, assigned, wrapped, ambiguous, short, and commented calls", () => {
                const graph = {
                    nodes: [
                        {
                            id: "src/api.js#fetchUser",
                            kind: "function",
                            name: "fetchUser",
                            path: "src/api.js",
                            sig: "export async function fetchUser(id)",
                            span: "L1-L1",
                        },
                        {
                            id: "src/api.js#run",
                            kind: "function",
                            name: "run",
                            path: "src/api.js",
                            sig: "export async function run()",
                            span: "L2-L2",
                        },
                        {
                            id: "src/api.js#go",
                            kind: "function",
                            name: "go",
                            path: "src/api.js",
                            sig: "export async function go()",
                            span: "L3-L3",
                        },
                        {
                            id: "src/api.js#dualName",
                            kind: "function",
                            name: "dualName",
                            path: "src/api.js",
                            sig: "export async function dualName()",
                            span: "L4-L4",
                        },
                        {
                            id: "src/sync.js#dualName",
                            kind: "function",
                            name: "dualName",
                            path: "src/sync.js",
                            sig: "export function dualName()",
                            span: "L1-L1",
                        },
                    ],
                    edges: [],
                };

                const fileContents = new Map([
                    [
                        "src/api.js",
                        [
                            "export async function fetchUser(id) { return id; }",
                            "export async function run() { return 1; }",
                            "export async function go() { return 2; }",
                            "export async function dualName() { return 3; }",
                        ].join("\n"),
                    ],
                    ["src/sync.js", "export function dualName() { return 0; }\n"],
                    [
                        "src/consumer.js",
                        [
                            'import { fetchUser } from "./api.js";',
                            "export async function safePatterns(emitter, flag) {",
                            "    await fetchUser(1);",
                            "    const p = fetchUser(2);",
                            "    void fetchUser(3);",
                            "    fetchUser(4).catch(() => {});",
                            "    fetchUser(5).then(() => {});",
                            "    fetchUser(6).finally(() => {});",
                            "    fetchUser(7)",
                            "        .catch(() => {});",
                            "    await Promise.all([fetchUser(8)]);",
                            "    await Promise.all([",
                            "        fetchUser(9),",
                            "        fetchUser(10),",
                            "    ]);",
                            "    await Promise.race([fetchUser(11)]);",
                            "    await Promise.allSettled([fetchUser(12)]);",
                            "    await Promise.any([fetchUser(13)]);",
                            "    queueMicrotask(() => fetchUser(14));",
                            "    setImmediate(() => fetchUser(15));",
                            "    setTimeout(() => fetchUser(16), 0);",
                            '    emitter.on("tick", () => fetchUser(17));',
                            '    emitter.once("boot", () => fetchUser(18));',
                            "    const x = flag ? fetchUser(19) : null;",
                            "    const y = flag",
                            "        ? fetchUser(20)",
                            "        : fetchUser(21);",
                            "    // fetchUser(22);",
                            '    const msg = "fetchUser(23);";',
                            "    run();",
                            "    go();",
                            "    dualName();",
                            "    return fetchUser(24);",
                            "}",
                            "function* gen() {",
                            "    yield fetchUser(25);",
                            "}",
                        ].join("\n"),
                    ],
                ]);

                const findings = detectFloatingPromises(graph, fileContents);
                assert.deepEqual(findings, []);
            });

            it("respects fileFilter and touchedLinesByFile", () => {
                const graph = {
                    nodes: [
                        {
                            id: "src/a.js#syncRecords",
                            kind: "function",
                            name: "syncRecords",
                            path: "src/a.js",
                            sig: "export async function syncRecords()",
                        },
                    ],
                };
                const fileContents = new Map([
                    ["src/a.js", "export async function syncRecords() {}\n"],
                    ["src/b.js", "function f() {\n    syncRecords();\n    syncRecords();\n}\n"],
                    ["src/c.js", "function g() {\n    syncRecords();\n}\n"],
                ]);

                const byFilter = detectFloatingPromises(graph, fileContents, { fileFilter: (p) => p === "src/c.js" });
                assert.equal(byFilter.length, 1);
                assert.equal(byFilter[0].file, "src/c.js");

                const byLines = detectFloatingPromises(graph, fileContents, {
                    touchedLinesByFile: new Map([["src/b.js", new Set([3])]]),
                });
                assert.equal(byLines.length, 1);
                assert.equal(byLines[0].file, "src/b.js");
                assert.equal(byLines[0].line, 3);
            });
        });

        describe("detectTestTrapsInFile", () => {
            it("detects test_only, test_skip (full and diff scans), test_sleep, and tautological_assert in test files", () => {
                const jsTest = [
                    'import { describe, it } from "node:test";',
                    'import assert from "node:assert/strict";',
                    'describe.only("focused suite", () => {',
                    '    it.skip("skipped case", () => {});',
                    '    xit("legacy xit", () => {});',
                    '    it("sleeps and tautologies", async () => {',
                    "        await new Promise((r) => setTimeout(r, 1500));",
                    "        await new Promise((resolve) => {",
                    "            setTimeout(resolve, 2000);",
                    "        });",
                    "        assert.ok(true);",
                    '        assert.strictEqual("same", "same");',
                    "        assert.equal(val, val);",
                    "        expect(true).toBe(true);",
                    "    });",
                    "});",
                ].join("\n");

                const repoMode = detectTestTrapsInFile("test/sample.test.js", jsTest, { diffMode: false });
                const repoRules = repoMode.map((f) => `${f.rule}@L${f.line}`);
                assert.ok(repoRules.includes("test_only@L3"));
                // Q10/TR-012: test_skip is reported on full scans too, not only in diff mode
                assert.ok(repoRules.includes("test_skip@L4"), "test_skip fires on full scans");
                assert.ok(repoRules.includes("test_skip@L5"), "legacy xit fires on full scans");
                assert.ok(repoRules.includes("test_sleep@L7"));
                assert.ok(repoRules.includes("test_sleep@L9"));
                assert.ok(repoRules.includes("tautological_assert@L11"));
                assert.ok(repoRules.includes("tautological_assert@L12"));
                assert.ok(repoRules.includes("tautological_assert@L13"));
                assert.ok(repoRules.includes("tautological_assert@L14"));

                const diffFindings = detectTestTrapsInFile("test/sample.test.js", jsTest, { diffMode: true });
                const diffRules = diffFindings.map((f) => `${f.rule}@L${f.line}`);
                assert.ok(diffRules.includes("test_skip@L4"));
                assert.ok(diffRules.includes("test_skip@L5"));
                assert.equal(diffFindings.find((f) => f.rule === "test_only").severity, "critical");
                assert.equal(diffFindings.find((f) => f.rule === "test_skip").severity, "medium");
                assert.equal(diffFindings.find((f) => f.rule === "test_sleep").severity, "medium");
                assert.equal(diffFindings.find((f) => f.rule === "tautological_assert").severity, "high");
                for (const f of diffFindings) assert.equal(f.category, "integrity_tests");
            });

            it("detects Python and Luau test traps", () => {
                const pyTest = [
                    "import time, pytest",
                    "@pytest.mark.skip",
                    "def test_slow():",
                    "    time.sleep(1.5)",
                    "    assert True",
                ].join("\n");
                const pyFindings = detectTestTrapsInFile("tests/test_worker.py", pyTest, { diffMode: true });
                const pyRules = new Set(pyFindings.map((f) => f.rule));
                assert.ok(pyRules.has("test_skip"));
                assert.ok(pyRules.has("test_sleep"));
                assert.ok(pyRules.has("tautological_assert"));

                const luauTest = ["local function test_delay()", "    task.wait(2)", "end"].join("\n");
                const luauFindings = detectTestTrapsInFile("tests/delay.spec.luau", luauTest);
                assert.equal(luauFindings.length, 1);
                assert.equal(luauFindings[0].rule, "test_sleep");
            });

            it("produces zero false positives for non-test files, short sleeps, valid assertions, comments, strings, and regexes", () => {
                assert.deepEqual(
                    detectTestTrapsInFile("src/app.js", "it.only('x', () => {}); assert.ok(true);", { diffMode: true }),
                    [],
                );

                const cleanTest = [
                    'import { describe, it } from "node:test";',
                    'import assert from "node:assert/strict";',
                    "// it.only('commented out')",
                    "/* describe.only('block comment') assert.ok(true) */",
                    "const pattern = /\\bit\\.only\\s*\\(/;",
                    'const doc = "assert.ok(true); it.only(); new Promise(r => setTimeout(r, 5000))";',
                    'describe("clean", () => {',
                    '    it("works", async () => {',
                    "        await new Promise((r) => setTimeout(r, 50));",
                    "        const guard = setTimeout(() => cleanup(), 5000);",
                    "        await new Promise((resolveDone, rejectDone) => {",
                    "            const timer = setTimeout(() => rejectDone(new Error('timeout')), 3000);",
                    "            clearTimeout(timer);",
                    "            resolveDone(1);",
                    "        });",
                    "        await new Promise((resolveExit) => {",
                    '            proc.once("exit", resolveExit);',
                    "            setTimeout(resolveExit, 1500);",
                    "        });",
                    '        assert.strictEqual("actual", "expected");',
                    "        assert.strictEqual(count, count + 1);",
                    "        assert.ok(Boolean(guard));",
                    "    });",
                    "});",
                ].join("\n");
                assert.deepEqual(detectTestTrapsInFile("test/clean.test.js", cleanTest, { diffMode: true }), []);

                const cleanPy = [
                    "# assert True",
                    'DOC = "time.sleep(5)"',
                    "def test_ok():",
                    "    time.sleep(0.05)",
                    "    assert True == compute()",
                ].join("\n");
                assert.deepEqual(detectTestTrapsInFile("tests/test_clean.py", cleanPy, { diffMode: true }), []);
            });
        });

        describe("detectUnsafeSinksInFile", () => {
            it("flags shell template interpolation, SQL template interpolation, dynamic eval/new Function, and live hardcoded secrets in production files", () => {
                const ghToken = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7"].join("_");
                const finePat = ["github_pat", "11ABCDEFG_0123456789abcdefghijKLMNOP"].join("_");
                const apiKey = ["sk", "live", "9a8b7c6d5e4f3a2b1c0d9e8f7a6b"].join("-");
                const awsKey = ["AKIA", "IOSFODNN7REALKEY"].join("");
                const pemHdr = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");

                const prodCode = [
                    'import { exec, execSync } from "node:child_process";',
                    "export function dangerous(dir, id, expr, db) {",
                    "    exec(`ls -la ${dir}`);",
                    "    execSync(`rm -rf ${dir}`);",
                    "    db.query(`SELECT * FROM users WHERE id = ${id}`);",
                    "    db.prepare(`DELETE FROM sessions WHERE sid = ${id}`);",
                    "    eval(expr);",
                    "    const fn = new Function('x', expr);",
                    `    const t1 = "${ghToken}";`,
                    `    const t2 = "${finePat}";`,
                    `    const t3 = "${apiKey}";`,
                    `    const t4 = "${awsKey}";`,
                    `    const t5 = "${pemHdr}";`,
                    "    return [fn, t1, t2, t3, t4, t5];",
                    "}",
                ].join("\n");

                const findings = detectUnsafeSinksInFile("src/service.js", prodCode);
                const unsafeLines = findings.filter((f) => f.rule === "unsafe_sink").map((f) => f.line);
                const secretLines = findings.filter((f) => f.rule === "hardcoded_secret").map((f) => f.line);

                assert.deepEqual(unsafeLines, [3, 4, 5, 6, 7, 8]);
                assert.deepEqual(secretLines, [9, 10, 11, 12, 13]);
                for (const f of findings) {
                    assert.equal(f.category, "slop_correctness");
                    assert.equal(f.severity, f.rule === "hardcoded_secret" ? "critical" : "high");
                }
            });

            it("produces zero false positives for non-production zones, parameterized SQL, static exec/eval, RegExp.exec, and dummy/regex secrets", () => {
                const unsafeSample = "exec(`rm -rf ${dir}`); eval(userCode);";
                assert.deepEqual(detectUnsafeSinksInFile("test/sink.test.js", unsafeSample), []);
                assert.deepEqual(detectUnsafeSinksInFile("docs/guide.md", unsafeSample), []);
                assert.deepEqual(detectUnsafeSinksInFile("fixtures/sample.js", unsafeSample), []);
                assert.deepEqual(detectUnsafeSinksInFile("vendor/lib.js", unsafeSample), []);
                assert.deepEqual(detectUnsafeSinksInFile("dist/bundle.min.js", unsafeSample), []);

                const fakeGh = ["ghp", "example123456789012345678901234567890"].join("_");
                const dummyAws = ["AKIA", "DUMMY01234567890"].join("");
                const xxxxKey = ["sk", "live", "xxxxxxxxxxxxxxxxxxxxxxxxxxxx"].join("-");

                const cleanProd = [
                    'import { execFileSync, execSync } from "node:child_process";',
                    "const TOKEN_RE = /ghp_[A-Za-z0-9]{30,}/;",
                    'const KEY_RE = new RegExp("AKIA[0-9A-Z]{16}");',
                    "export function safe(dir, id, db, re) {",
                    '    execFileSync("ls", ["-la", dir]);',
                    '    execSync("echo ok");',
                    "    execSync(`echo static`);",
                    "    const m = re.exec(`prefix-${id}`);",
                    "    db.query(`SELECT * FROM users WHERE id = $1`, [id]);",
                    "    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);",
                    '    db.prepare(`SELECT * FROM nodes WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids);',
                    "    db.exec(`DELETE FROM graph_edges WHERE kind IN (${NON_CODE_KINDS_SQL})`);",
                    '    eval("1 + 1");',
                    '    const f = new Function("a", "return a + 1");',
                    `    const ex1 = "${fakeGh}";`,
                    `    const ex2 = "${dummyAws}";`,
                    `    const ex3 = "${xxxxKey}";`,
                    "    // eval(userInput); exec(`rm -rf ${dir}`);",
                    '    const note = "db.query(`SELECT * FROM t WHERE id = ${id}`)";',
                    "    return [m, f, TOKEN_RE, KEY_RE, ex1, ex2, ex3, note];",
                    "}",
                ].join("\n");

                assert.deepEqual(detectUnsafeSinksInFile("src/safe.js", cleanProd), []);
            });
        });

        describe("detectEnvVarDrift", () => {
            it("flags undocumented production env vars once at first reference and ignores documented, standard, and non-prod refs", () => {
                const tmp = mkdtempSync(join(tmpdir(), "plexer-env-drift-"));
                try {
                    writeFileSync(
                        join(tmp, ".env.example"),
                        [
                            "# Database config",
                            "DATABASE_URL=postgres://localhost/app",
                            "export API_BASE_URL=https://api.example.com",
                        ].join("\n") + "\n",
                        "utf8",
                    );

                    const fileContents = new Map([
                        [
                            "src/a.js",
                            [
                                "export const cfg = {",
                                "    db: process.env.DATABASE_URL,",
                                '    api: process.env["API_BASE_URL"],',
                                "    env: process.env.NODE_ENV,",
                                "    path: process.env.PATH,",
                                "    home: process.env.HOME,",
                                "    npm: process.env.NPM_CONFIG_REGISTRY,",
                                "    secret: process.env.STRIPE_WEBHOOK_SECRET,",
                                '    tenant: process.env["TENANT_SIGNING_KEY"],',
                                "    // process.env.COMMENTED_ONLY_VAR",
                                '    doc: "process.env.STRING_ONLY_VAR",',
                                "};",
                            ].join("\n"),
                        ],
                        ["src/b.js", ["export const duplicateRef = process.env.STRIPE_WEBHOOK_SECRET;"].join("\n")],
                        [
                            "src/worker.py",
                            [
                                "import os",
                                'TOKEN = os.getenv("WORKER_QUEUE_TOKEN")',
                                'BUCKET = os.environ["ARCHIVE_S3_BUCKET"]',
                                'HOME = os.environ.get("HOME")',
                            ].join("\n"),
                        ],
                        ["test/cfg.test.js", "const x = process.env.TEST_ONLY_UNLISTED_VAR;\n"],
                    ]);

                    const findings = detectEnvVarDrift(tmp, fileContents);
                    const syms = findings.map((f) => `${f.symbol}@${f.file}:L${f.line}`);
                    assert.deepEqual(syms, [
                        "STRIPE_WEBHOOK_SECRET@src/a.js:L8",
                        "TENANT_SIGNING_KEY@src/a.js:L9",
                        "WORKER_QUEUE_TOKEN@src/worker.py:L2",
                        "ARCHIVE_S3_BUCKET@src/worker.py:L3",
                    ]);
                    for (const f of findings) {
                        assert.equal(f.rule, "env_var_drift");
                        assert.equal(f.category, "integrity_tests");
                        assert.equal(f.severity, "low");
                    }
                } finally {
                    rmSync(tmp, { recursive: true, force: true });
                }
            });

            it("returns zero findings when no .env.example / .env.template / .env.sample exists", () => {
                const tmp = mkdtempSync(join(tmpdir(), "plexer-no-env-"));
                try {
                    const fileContents = new Map([
                        ["src/index.js", "export const k = process.env.CUSTOM_UNDOCUMENTED_VAR;\n"],
                    ]);
                    assert.deepEqual(detectEnvVarDrift(tmp, fileContents), []);
                } finally {
                    rmSync(tmp, { recursive: true, force: true });
                }
            });
        });

        describe("runGraphHealthDetectors (unified & self-check)", () => {
            it("combines all 4 detectors into normalized store.js finding shape", () => {
                const tmp = mkdtempSync(join(tmpdir(), "plexer-unified-detectors-"));
                try {
                    writeFileSync(join(tmp, ".env.template"), "KNOWN_KEY=1\n", "utf8");
                    const graph = {
                        nodes: [
                            {
                                id: "src/jobs.js#dispatchWebhook",
                                kind: "function",
                                name: "dispatchWebhook",
                                path: "src/jobs.js",
                                sig: "export async function dispatchWebhook()",
                            },
                        ],
                        edges: [],
                    };
                    const fileContents = new Map([
                        [
                            "src/jobs.js",
                            [
                                "export async function dispatchWebhook() {}",
                                "export function runJob(cmd) {",
                                "    dispatchWebhook();",
                                "    eval(cmd);",
                                "    return process.env.MISSING_WEBHOOK_URL;",
                                "}",
                            ].join("\n"),
                        ],
                        ["test/jobs.test.js", ['it.only("focused", () => {', "    assert.ok(true);", "});"].join("\n")],
                    ]);

                    const findings = runGraphHealthDetectors(tmp, graph, fileContents, { diffMode: true });
                    const rules = new Set(findings.map((f) => f.rule));
                    assert.ok(rules.has("floating_promise"));
                    assert.ok(rules.has("unsafe_sink"));
                    assert.ok(rules.has("env_var_drift"));
                    assert.ok(rules.has("test_only"));
                    assert.ok(rules.has("tautological_assert"));

                    for (const f of findings) {
                        assert.ok(typeof f.rule === "string" && f.rule.length > 0, "rule must be non-empty");
                        assert.ok(
                            [
                                "architecture",
                                "dead_code",
                                "duplication",
                                "slop_correctness",
                                "integrity_tests",
                            ].includes(f.category),
                            `unexpected category ${f.category}`,
                        );
                        assert.ok(
                            ["critical", "high", "medium", "low", "info"].includes(f.severity),
                            `unexpected severity ${f.severity}`,
                        );
                        assert.ok(typeof f.file === "string" && f.file.length > 0, "file must be non-empty");
                        assert.ok(Number.isInteger(f.line) && f.line >= 1, `invalid line ${f.line}`);
                        assert.ok(
                            Number.isInteger(f.endLine) && f.endLine >= f.line,
                            `invalid endLine ${f.endLine} < ${f.line}`,
                        );
                        assert.ok(typeof f.message === "string" && f.message.length > 0, "message must be non-empty");
                        assert.ok(f.symbol === null || typeof f.symbol === "string");
                    }
                } finally {
                    rmSync(tmp, { recursive: true, force: true });
                }
            });

            it("yields 0 findings when scanning src/health/detectors.js itself", () => {
                const rel = "src/health/detectors.js";
                const selfSrc = readFileSync(join(REPO_ROOT, rel), "utf8");
                const graph = {
                    nodes: [{ id: `${rel}`, kind: "file", path: rel, name: "detectors.js" }],
                    edges: [],
                };
                const findings = runGraphHealthDetectors(REPO_ROOT, graph, new Map([[rel, selfSrc]]), {
                    diffMode: true,
                });
                assert.deepEqual(findings, []);
            });
        });
    });
});

describe("detectors: cached detectors, oracle and radar", () => {
    const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

    function withTempDir(fn) {
        const dir = mkdtempSync(join(tmpdir(), "plexer-wave6-"));
        try {
            return fn(dir);
        } finally {
            closeSqliteStores(dir);
            rmSync(dir, { recursive: true, force: true });
        }
    }

    describe("Wave 6 — (a) unsafe_sink SQL placeholder & PRAGMA hygiene", () => {
        it("allows safe SQL ? and $N placeholder builders, local ph vars, static ternary cols, and local static pragma helpers", () => {
            const safeSqlFile = [
                "function forEachInChunk(items, chunkSize, fn) {",
                "    for (let off = 0; off < items.length; off += chunkSize) {",
                "        const slice = items.slice(off, off + chunkSize);",
                '        fn(slice, slice.map(() => "?").join(","));',
                "    }",
                "}",
                "export function safeQueries(db, ids, rawEdgesOnly) {",
                '    const cols = rawEdgesOnly ? "path, mtime_ms" : "path, mtime_ms, nodes_json";',
                '    const ph = ids.map(() => "?").join(", ");',
                '    const pgPh = ids.map((_, i) => `$${i + 1}`).join(", ");',
                '    const filled = new Array(ids.length).fill("?").join(",");',
                '    const repeated = "?,".repeat(ids.length).slice(0, -1);',
                "    const hasCol = (tbl, col) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${tbl}') WHERE name = ?`).get(col));",
                '    const ok1 = hasCol("graph_edges", "sites_blob");',
                '    const ok2 = hasCol("ask_docs", "terms_blob");',
                '    db.prepare(`SELECT ${cols} FROM files WHERE path IN (${ids.map(() => "?").join(",")})`).all(...ids);',
                "    db.prepare(`SELECT * FROM nodes WHERE id IN (${ph})`).all(...ids);",
                "    db.query(`SELECT * FROM users WHERE id IN (${pgPh})`, ids);",
                "    db.prepare(`DELETE FROM items WHERE id IN (${filled})`).run(...ids);",
                "    db.prepare(`SELECT * FROM items WHERE id IN (${repeated})`).all(...ids);",
                "    forEachInChunk(ids, 100, (slice, chunkPh) => {",
                "        db.prepare(`SELECT * FROM nodes WHERE id IN (${chunkPh})`).all(...slice);",
                "    });",
                "    for (const tbl of ['users', 'sessions']) {",
                "        db.prepare(`SELECT 1 FROM pragma_table_info('${tbl}')`).all();",
                "    }",
                "    return [ok1, ok2];",
                "}",
            ].join("\n");

            const findings = detectUnsafeSinksInFile("src/db/queries.js", safeSqlFile);
            assert.deepEqual(findings, []);
        });

        it("still catches real SQLi including WHERE interpolation, raw ids.join, unvalidated IN, and exported pragma_table_info", () => {
            const unsafeSqlFile = [
                "export function vulnerable(db, userId, ids, userTable, rawIn) {",
                "    db.query(`SELECT * FROM users WHERE id = ${userId}`);",
                "    db.prepare(`DELETE FROM sessions WHERE id = ${userId}`).run();",
                '    db.query(`SELECT * FROM users WHERE id IN (${ids.join(",")})`);',
                "    db.query(`SELECT * FROM users WHERE id IN (${rawIn})`);",
                '    db.prepare(`SELECT * FROM ${userTable} WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids);',
                "}",
                "export function inspectArbitraryTable(tbl, db) {",
                "    return db.prepare(`SELECT 1 FROM pragma_table_info('${tbl}')`).all();",
                "}",
            ].join("\n");

            const findings = detectUnsafeSinksInFile("src/db/vuln.js", unsafeSqlFile);
            const lines = findings.filter((f) => f.rule === "unsafe_sink").map((f) => f.line);
            assert.deepEqual(lines, [2, 3, 4, 5, 6, 9]);
        });

        it("produces zero unsafe_sink false positives on plexer's own extract-cache.js and sqlite-store.js", () => {
            for (const rel of ["src/graph/extract-cache.js", "src/storage/sqlite-store.js"]) {
                const src = readFileSync(join(REPO_ROOT, rel), "utf8");
                const findings = detectUnsafeSinksInFile(rel, src).filter((f) => f.rule === "unsafe_sink");
                assert.deepEqual(findings, [], `expected 0 unsafe_sink findings in ${rel}`);
            }
        });
    });

    describe("Wave 6 — (b) Per-file detector cache & <5ms prewarmed health check", () => {
        it("caches detectTestTrapsInFile & detectUnsafeSinksInFile with exact equivalence, touchedLines filtering, and speedup", () => {
            const prevNoCas = process.env.PLEXER_NO_HEALTH_CAS;
            process.env.PLEXER_NO_HEALTH_CAS = "1";
            try {
                const bigProdLines = [
                    'import { exec } from "node:child_process";',
                    "export function entry(db, userId, dir) {",
                    "    db.query(`SELECT * FROM users WHERE id = ${userId}`);",
                    "    exec(`ls ${dir}`);",
                ];
                for (let i = 0; i < 600; i++) {
                    bigProdLines.push(`    const v${i} = "safe string literal line ${i} with /regex/ and padding";`);
                }
                bigProdLines.push("    return userId;");
                bigProdLines.push("}");
                const bigProd = bigProdLines.join("\n");

                const direct = detectUnsafeSinksInFile("src/big.js", bigProd);
                const tCold0 = performance.now();
                const cold = runFileHealthDetectorsCached("src/big.js", bigProd, {
                    zone: "production",
                    diffMode: true,
                });
                const coldMs = performance.now() - tCold0;
                assert.deepEqual(cold, direct);

                // Mutating returned finding must not poison cache
                cold[0].message = "MUTATED";

                const tWarm0 = performance.now();
                let warm;
                for (let k = 0; k < 20; k++) {
                    warm = runFileHealthDetectorsCached("src/big.js", bigProd, { zone: "production", diffMode: true });
                }
                const warmAvgMs = (performance.now() - tWarm0) / 20;
                assert.deepEqual(warm, direct);
                assert.ok(warm[0].message !== "MUTATED", "cached entry must be isolated from caller mutations");
                assert.ok(
                    warmAvgMs < coldMs || warmAvgMs < 0.5,
                    `expected warm cache hit (${warmAvgMs.toFixed(3)}ms) faster than cold (${coldMs.toFixed(3)}ms)`,
                );

                // touchedLines filtering hits the same full-file cache entry without a miss
                const line3Only = runFileHealthDetectorsCached("src/big.js", bigProd, {
                    zone: "production",
                    diffMode: true,
                    touchedLines: new Set([3]),
                });
                assert.deepEqual(
                    line3Only,
                    detectUnsafeSinksInFile("src/big.js", bigProd, { touchedLines: new Set([3]) }),
                );

                // Test zone diffMode separation (diffMode=false vs diffMode=true)
                const testSrc = [
                    'describe("suite", () => {',
                    '    it.skip("skipped", () => {});',
                    '    it.only("focused", () => { assert.ok(true); });',
                    "});",
                ].join("\n");
                const testFull = runFileHealthDetectorsCached("test/a.test.js", testSrc, {
                    zone: "test",
                    diffMode: false,
                });
                const testDiff = runFileHealthDetectorsCached("test/a.test.js", testSrc, {
                    zone: "test",
                    diffMode: true,
                });
                assert.deepEqual(testFull, detectTestTrapsInFile("test/a.test.js", testSrc, { diffMode: false }));
                assert.deepEqual(testDiff, detectTestTrapsInFile("test/a.test.js", testSrc, { diffMode: true }));
                // Q10/TR-012: test_skip is reported on full scans as well as diff scans
                assert.equal(
                    testFull.some((f) => f.rule === "test_skip"),
                    true,
                );
                assert.equal(
                    testDiff.some((f) => f.rule === "test_skip"),
                    true,
                );

                // Changed content invalidates cache
                const modifiedProd = `// moves every line\n${bigProd}`;
                const modified = runFileHealthDetectorsCached("src/big.js", modifiedProd, {
                    zone: "production",
                    diffMode: true,
                });
                assert.deepEqual(modified, detectUnsafeSinksInFile("src/big.js", modifiedProd));
            } finally {
                if (prevNoCas === undefined) delete process.env.PLEXER_NO_HEALTH_CAS;
                else process.env.PLEXER_NO_HEALTH_CAS = prevNoCas;
            }
        });
    });

    describe("Wave 6 — (c) Advisory Swarm Conflict Radar", () => {
        it("detects direct-file and 1-hop caller/callee conflicts across sessions, avoids self-conflicts, and expires on TTL", () => {
            withTempDir((tmp) => {
                const repo = join(tmp, "repo");
                mkdirSync(repo, { recursive: true });
                let clock = 1_000_000;
                const store = createWorkingCapsuleStore({ ttlMs: 30 * 60_000, nowFn: () => clock });

                const graph = {
                    nodes: [
                        {
                            id: "src/routes.js#handleLogin",
                            path: "src/routes.js",
                            kind: "function",
                            name: "handleLogin",
                        },
                        { id: "src/auth.js#verifyToken", path: "src/auth.js", kind: "function", name: "verifyToken" },
                        { id: "src/crypto.js#hmacDigest", path: "src/crypto.js", kind: "function", name: "hmacDigest" },
                        {
                            id: "src/unrelated.js#renderFooter",
                            path: "src/unrelated.js",
                            kind: "function",
                            name: "renderFooter",
                        },
                    ],
                    edges: [
                        { source: "src/routes.js#handleLogin", target: "src/auth.js#verifyToken", relation: "calls" },
                        { source: "src/auth.js#verifyToken", target: "src/crypto.js#hmacDigest", relation: "calls" },
                    ],
                };

                // Worker A edits src/auth.js (direct), Worker B edits caller src/routes.js,
                // Worker C edits callee src/crypto.js, Worker D edits unrelated file
                store.recordEdit(repo, {
                    sessionId: "worker-a",
                    relFile: "src/auth.js",
                    symbols: ["verifyToken"],
                    now: clock,
                });
                store.recordEdit(repo, {
                    sessionId: "worker-b",
                    relFile: "src/routes.js",
                    symbols: ["handleLogin"],
                    now: clock,
                });
                store.recordEdit(repo, {
                    sessionId: "worker-c",
                    relFile: "src/crypto.js",
                    symbols: ["hmacDigest"],
                    now: clock,
                });
                store.recordEdit(repo, {
                    sessionId: "worker-d",
                    relFile: "src/unrelated.js",
                    symbols: ["renderFooter"],
                    now: clock,
                });

                // Same sessionId (worker-a) must NEVER self-conflict on direct file
                const selfOnlyStore = createWorkingCapsuleStore({ ttlMs: 30 * 60_000, nowFn: () => clock });
                selfOnlyStore.recordEdit(repo, {
                    sessionId: "worker-a",
                    relFile: "src/auth.js",
                    symbols: ["verifyToken"],
                    now: clock,
                });
                const selfConflicts = selfOnlyStore.detectSessionConflicts(repo, {
                    sessionId: "worker-a",
                    relFile: "src/auth.js",
                    symbols: ["verifyToken"],
                    graph,
                    now: clock,
                });
                assert.deepEqual(selfConflicts, { direct: [], cone: [] });
                assert.equal(formatConflictWarning(selfConflicts), "");

                // Default conflict detection reports direct same-file conflict only (no noisy 1-hop cone spam)
                const conflicts = store.detectSessionConflicts(repo, {
                    sessionId: "worker-z",
                    relFile: "src/auth.js",
                    symbols: ["verifyToken"],
                    graph,
                    windowMs: 15 * 60_000,
                    now: clock + 5_000,
                });

                assert.equal(conflicts.direct.length, 1);
                assert.equal(conflicts.direct[0].sessionId, "worker-a");
                assert.equal(conflicts.direct[0].relFile, "src/auth.js");
                assert.deepEqual(conflicts.direct[0].overlapSymbols, ["verifyToken"]);
                assert.equal(conflicts.cone.length, 0, "default conflict detection must suppress 1-hop cone spam");

                const warning = store.formatConflictWarning(conflicts);
                assert.ok(warning.startsWith("[plexer] other sessions are editing here: "));
                assert.ok(!warning.includes("\n"), "warning must be single-line");
                assert.match(warning, /worker-a on src\/auth\.js/);
                assert.ok(!warning.includes("worker-b"));
                assert.ok(!warning.includes("worker-c"));
                assert.ok(!warning.includes("worker-d"));

                // Opting into includeCone: true still surfaces 1-hop caller/callee conflicts when requested
                const withCone = store.detectSessionConflicts(repo, {
                    sessionId: "worker-z",
                    relFile: "src/auth.js",
                    symbols: ["verifyToken"],
                    graph,
                    includeCone: true,
                    windowMs: 15 * 60_000,
                    now: clock + 5_000,
                });
                assert.equal(withCone.cone.length, 2);
                assert.deepEqual(
                    withCone.cone.map((c) => `${c.sessionId}:${c.relFile}:${c.direction}`),
                    ["worker-b:src/routes.js:caller", "worker-c:src/crypto.js:callee"],
                );
                const coneWarning = store.formatConflictWarning(withCone, { includeCone: true });
                assert.match(coneWarning, /worker-b on src\/routes\.js \(caller\)/);
                assert.match(coneWarning, /worker-c on src\/crypto\.js \(callee\)/);
                assert.ok(!coneWarning.includes("worker-d"));

                // Window expiry: after 16 minutes (> 15m windowMs), touches expire cleanly
                const expired = store.detectSessionConflicts(repo, {
                    sessionId: "worker-z",
                    relFile: "src/auth.js",
                    symbols: ["verifyToken"],
                    graph,
                    windowMs: 15 * 60_000,
                    now: clock + 16 * 60_000,
                });
                assert.deepEqual(expired, { direct: [], cone: [] });
                assert.equal(store.formatConflictWarning(expired), "");
            });
        });
    });

    describe("Wave 6 — (d) Deterministic capsule hygiene & test/temp scratch filtering", () => {
        it("filters test/temp scratch paths when production edits exist, keeps them when sole edits or explicitly requested, and is strictly deterministic", () => {
            withTempDir((tmp) => {
                const repo = join(tmp, "repo");
                mkdirSync(repo, { recursive: true });

                assert.equal(isTestOrScratchPath("test/auth.test.js"), true);
                assert.equal(isTestOrScratchPath("tests/test_auth.py"), true);
                assert.equal(isTestOrScratchPath("src/__tests__/auth.js"), true);
                assert.equal(isTestOrScratchPath("src/auth.spec.ts"), true);
                assert.equal(isTestOrScratchPath("/tmp/scratch.js"), true);
                assert.equal(isTestOrScratchPath("src/auth.js"), false);

                // 1. Mixed prod + test/temp edits -> edited: excludes test/temp noise
                const sMixed = createWorkingCapsuleStore({ nowFn: () => 5000 });
                sMixed.recordEdit(repo, { sessionId: "s1", relFile: "test/auth.test.js", symbols: ["t1"] });
                sMixed.recordEdit(repo, { sessionId: "s1", relFile: "tests/unit.py", symbols: ["t2"] });
                sMixed.recordEdit(repo, { sessionId: "s1", relFile: "src/__tests__/spec.ts", symbols: ["t3"] });
                sMixed.recordEdit(repo, { sessionId: "s1", relFile: "src/foo.spec.js", symbols: ["t4"] });
                sMixed.recordEdit(repo, { sessionId: "s1", relFile: "/tmp/scratch.js", symbols: ["tmpFn"] });
                sMixed.recordEdit(repo, { sessionId: "s1", relFile: "src/auth.js", symbols: ["verifyToken"] });

                const capProd = sMixed.formatCapsule(repo, { forSessionId: "s2" });
                assert.ok(capProd && capProd.includes("edited: src/auth.js (verifyToken)"));
                assert.ok(!capProd.includes("test/auth.test.js"));
                assert.ok(!capProd.includes("tests/unit.py"));
                assert.ok(!capProd.includes("src/__tests__/spec.ts"));
                assert.ok(!capProd.includes("src/foo.spec.js"));
                assert.ok(!capProd.includes("/tmp/scratch.js"));

                // Explicitly requesting includeTests shows them
                const capWithTests = sMixed.formatCapsule(repo, { forSessionId: "s2", includeTests: true });
                assert.ok(capWithTests && capWithTests.includes("test/auth.test.js"));

                // 2. Test-only edits -> still shown because they are the ONLY edits
                const sTestOnly = createWorkingCapsuleStore({ nowFn: () => 5000 });
                sTestOnly.recordEdit(repo, { sessionId: "s1", relFile: "test/only.test.js", symbols: ["caseA"] });
                const capTestOnly = sTestOnly.formatCapsule(repo, { forSessionId: "s2" });
                assert.ok(capTestOnly && capTestOnly.includes("edited: test/only.test.js (caseA)"));

                // 3. Strict determinism across different insertion orders and timestamps
                const storeA = createWorkingCapsuleStore({ nowFn: () => 10_000 });
                storeA.recordEdit(repo, {
                    sessionId: "s1",
                    relFile: "src/z.js",
                    symbols: ["zeta", "alpha"],
                    now: 10_001,
                });
                storeA.recordEdit(repo, {
                    sessionId: "s1",
                    relFile: "src/a.js",
                    symbols: ["beta", "aardvark"],
                    now: 10_050,
                });

                const storeB = createWorkingCapsuleStore({ nowFn: () => 999_000 });
                storeB.recordEdit(repo, {
                    sessionId: "s1",
                    relFile: "src/a.js",
                    symbols: ["aardvark", "beta"],
                    now: 999_003,
                });
                storeB.recordEdit(repo, {
                    sessionId: "s1",
                    relFile: "src/z.js",
                    symbols: ["alpha", "zeta"],
                    now: 999_004,
                });

                const outA = storeA.formatCapsule(repo, { forSessionId: "s2", now: 10_100 });
                const outB = storeB.formatCapsule(repo, { forSessionId: "s2", now: 999_100 });
                assert.equal(
                    outA,
                    outB,
                    "capsule output must be byte-for-byte deterministic regardless of insertion order or timestamps",
                );
            });
        });
    });
});
