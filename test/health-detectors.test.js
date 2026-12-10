import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
    detectEnvVarDrift,
    detectFloatingPromises,
    detectTestTrapsInFile,
    detectUnsafeSinksInFile,
    runGraphHealthDetectors,
} from "../src/health/detectors.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

describe("graph-powered health detectors (src/health/detectors.js)", () => {
    describe("detectFloatingPromises", () => {
        it("flags cross-file, same-file, directly-imported ambiguous, method, and Python floating async calls", () => {
            const graph = {
                nodes: [
                    { id: "src/worker.js#syncRemoteState", kind: "function", name: "syncRemoteState", path: "src/worker.js", sig: "export async function syncRemoteState(id)", span: "L1-L3" },
                    { id: "src/worker.js#run", kind: "function", name: "run", path: "src/worker.js", sig: "export async function run()", span: "L4-L6" },
                    { id: "src/worker.js#flushBatch", kind: "function", name: "flushBatch", path: "src/worker.js", span: "L7-L7" },
                    { id: "src/store.js#Store.persistRecord", kind: "method", name: "Store.persistRecord", owner: "Store", path: "src/store.js", sig: "async persistRecord(rec)", span: "L2-L4" },
                    { id: "src/py_worker.py#publish_event", kind: "function", name: "publish_event", path: "src/py_worker.py", span: "L1-L2" },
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

            assert.ok(hits.includes("src/worker.js:L9:run"), `expected same-file async run() to be flagged, got: ${hits}`);
            assert.ok(hits.includes("src/worker.js:L10:flushBatch"), `expected arrow async flushBatch() to be flagged, got: ${hits}`);
            assert.ok(hits.includes("src/app.js:L3:syncRemoteState"), `expected cross-file syncRemoteState() to be flagged, got: ${hits}`);
            assert.ok(hits.includes("src/app.js:L4:run"), `expected directly-imported ambiguous run() to be flagged, got: ${hits}`);
            assert.ok(hits.includes("src/app.js:L5:store.persistRecord"), `expected uniquely async method store.persistRecord() to be flagged, got: ${hits}`);
            assert.ok(hits.includes("src/store.js:L6:this.persistRecord"), `expected same-file this.persistRecord() to be flagged, got: ${hits}`);
            assert.ok(hits.includes("src/py_worker.py:L5:publish_event"), `expected Python async def publish_event() to be flagged, got: ${hits}`);

            for (const f of findings) {
                assert.equal(f.rule, "floating_promise");
                assert.equal(f.category, "slop_correctness");
                assert.equal(f.severity, "high");
            }
        });

        it("produces zero false positives for awaited, returned, voided, chained, assigned, wrapped, ambiguous, short, and commented calls", () => {
            const graph = {
                nodes: [
                    { id: "src/api.js#fetchUser", kind: "function", name: "fetchUser", path: "src/api.js", sig: "export async function fetchUser(id)", span: "L1-L1" },
                    { id: "src/api.js#run", kind: "function", name: "run", path: "src/api.js", sig: "export async function run()", span: "L2-L2" },
                    { id: "src/api.js#go", kind: "function", name: "go", path: "src/api.js", sig: "export async function go()", span: "L3-L3" },
                    { id: "src/api.js#dualName", kind: "function", name: "dualName", path: "src/api.js", sig: "export async function dualName()", span: "L4-L4" },
                    { id: "src/sync.js#dualName", kind: "function", name: "dualName", path: "src/sync.js", sig: "export function dualName()", span: "L1-L1" },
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
                [
                    "src/sync.js",
                    "export function dualName() { return 0; }\n",
                ],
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
                    { id: "src/a.js#syncRecords", kind: "function", name: "syncRecords", path: "src/a.js", sig: "export async function syncRecords()" },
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
        it("detects test_only, diff-only test_skip, test_sleep, and tautological_assert in test files", () => {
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
            assert.equal(repoMode.some((f) => f.rule === "test_skip"), false, "test_skip must NOT fire when diffMode is false");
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

            const luauTest = [
                "local function test_delay()",
                "    task.wait(2)",
                "end",
            ].join("\n");
            const luauFindings = detectTestTrapsInFile("tests/delay.spec.luau", luauTest);
            assert.equal(luauFindings.length, 1);
            assert.equal(luauFindings[0].rule, "test_sleep");
        });

        it("produces zero false positives for non-test files, short sleeps, valid assertions, comments, strings, and regexes", () => {
            assert.deepEqual(detectTestTrapsInFile("src/app.js", "it.only('x', () => {}); assert.ok(true);", { diffMode: true }), []);

            const cleanTest = [
                'import { describe, it } from "node:test";',
                'import assert from "node:assert/strict";',
                "// it.only('commented out')",
                "/* describe.only('block comment') assert.ok(true) */",
                'const pattern = /\\bit\\.only\\s*\\(/;',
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
                '    // eval(userInput); exec(`rm -rf ${dir}`);',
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
                    [
                        "src/b.js",
                        [
                            "export const duplicateRef = process.env.STRIPE_WEBHOOK_SECRET;",
                        ].join("\n"),
                    ],
                    [
                        "src/worker.py",
                        [
                            "import os",
                            'TOKEN = os.getenv("WORKER_QUEUE_TOKEN")',
                            'BUCKET = os.environ["ARCHIVE_S3_BUCKET"]',
                            'HOME = os.environ.get("HOME")',
                        ].join("\n"),
                    ],
                    [
                        "test/cfg.test.js",
                        "const x = process.env.TEST_ONLY_UNLISTED_VAR;\n",
                    ],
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
                        { id: "src/jobs.js#dispatchWebhook", kind: "function", name: "dispatchWebhook", path: "src/jobs.js", sig: "export async function dispatchWebhook()" },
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
                    [
                        "test/jobs.test.js",
                        [
                            'it.only("focused", () => {',
                            "    assert.ok(true);",
                            "});",
                        ].join("\n"),
                    ],
                ]);

                const findings = runGraphHealthDetectors(tmp, graph, fileContents, { diffMode: true });
                const rules = new Set(findings.map((f) => f.rule));
                assert.ok(rules.has("floating_promise"));
                assert.ok(rules.has("unsafe_sink"));
                assert.ok(rules.has("env_var_drift"));
                assert.ok(rules.has("test_only"));
                assert.ok(rules.has("tautological_assert"));

                for (const f of findings) {
                    assert.equal(typeof f.rule, "string");
                    assert.equal(typeof f.category, "string");
                    assert.equal(typeof f.severity, "string");
                    assert.equal(typeof f.file, "string");
                    assert.equal(typeof f.line, "number");
                    assert.equal(typeof f.endLine, "number");
                    assert.equal(typeof f.message, "string");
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
                nodes: [
                    { id: `${rel}`, kind: "file", path: rel, name: "detectors.js" },
                ],
                edges: [],
            };
            const findings = runGraphHealthDetectors(REPO_ROOT, graph, new Map([[rel, selfSrc]]), { diffMode: true });
            assert.deepEqual(findings, []);
        });
    });
});
