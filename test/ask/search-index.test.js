import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { explore } from "../../src/graph/explore.js";
import { filesUsingName } from "../../src/graph/callers.js";
import { rank } from "../../src/ask/rank.js";
import { updateSearchIndex, writeSearchIndex } from "../../src/ask/search-index.js";
import { wordsOfFile } from "../../src/ask/words.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { pointersFor, rankPlaces } from "../helpers/rank.js";
import {
    closeSqliteStores,
    openSqliteStore,
    prepareStmt,
    setSqliteMeta,
    withSqliteTransaction,
} from "../../src/storage/sqlite-store.js";

describe("word index", () => {
    let repo;
    const write = (path, text) => {
        mkdirSync(join(repo, path, ".."), { recursive: true });
        writeFileSync(join(repo, path), text);
    };
    const outDir = () => join(repo, "plexer");
    const rankIn = (question) =>
        rankPlaces(repo, question).ranked.map(({ node, score }) => [node.id, Number(score.toFixed(9))]);
    const best = (question) => rankIn(question)[0]?.[0];
    beforeEach(() => {
        repo = mkdtempSync(join(tmpdir(), "plexer-words-"));
        write(
            "src/store.js",
            "export function save(item) {\n    const receipt = item.id;\n    return receipt;\n}\n\nexport function load(id) {\n    return id;\n}\n",
        );
        write(
            "src/tax.js",
            "/** Rounds down to whole cents. */\nexport function computeTax(amount) {\n    return Math.floor(amount * 0.2);\n}\n",
        );
        write(
            "src/queue.js",
            'import { save } from "./store.js";\nexport class Queue {\n    capacity = 10;\n    push(job) {\n        return save(job);\n    }\n}\n',
        );
        write("docs/guide.md", "# Guide\n\n## Quarantine\n\nBroken jobs wait here.\n");
    });
    afterEach(() => {
        closeSqliteStores();
        rmSync(repo, { recursive: true, force: true });
    });

    it("finds a symbol by a word in its body, and by the comment above it", async () => {
        await buildGraph(repo, { graphOnly: true });
        assert.equal(best("receipt"), "src/store.js#save");
        assert.equal(best("cents"), "src/tax.js#computeTax");
    });

    it("keeps the documentation when everything is indexed again", async () => {
        const inDocs = () => pointersFor(repo, "where do broken jobs wait")[0].startsWith("docs/guide.md");
        await buildGraph(repo, { graphOnly: true });
        assert.ok(inDocs());
        await buildGraph(repo, { graphOnly: true, reuse: false });
        assert.ok(inDocs());
    });

    it("puts a named function above its many short callers", async () => {
        write(
            "src/charge.js",
            `export function chargeInvoice(invoice) {\n${"    invoice.total += invoice.lines.length;\n".repeat(80)}    return invoice;\n}\n`,
        );
        for (let i = 0; i < 8; i++)
            write(
                `src/job${i}.js`,
                `import { chargeInvoice } from "./charge.js";\nexport function job${i}() { return chargeInvoice(${i}); }\n`,
            );
        await buildGraph(repo, { graphOnly: true });
        for (const question of [
            "chargeInvoice",
            "How does chargeInvoice work?",
            "why does `chargeInvoice` add up the lines",
        ])
            assert.equal(best(question), "src/charge.js#chargeInvoice", question);
    });

    it("does not give the words of a deleted file to the next edited one", async () => {
        await buildGraph(repo, { graphOnly: true });
        write("src/z.js", "export function wormhole(galaxy) {\n    return galaxy.telescope;\n}\n");
        await buildGraph(repo, { graphOnly: true });
        unlinkSync(join(repo, "src/z.js"));
        await buildGraph(repo, { graphOnly: true });
        write("src/store.js", "export function save(item) {\n    return item;\n}\n");
        await buildGraph(repo, { graphOnly: true });
        assert.deepEqual(rankIn("galaxy telescope wormhole"), []);
    });

    it("ranks by the telling words of a chatty request", async () => {
        write("src/themes.js", "export function pickThem(them) {\n    return them.same || them.time;\n}\n");
        await buildGraph(repo, { graphOnly: true });
        assert.equal(
            best("I have the same trouble with them every time, could you look at how the receipt is made"),
            "src/store.js#save",
        );
        assert.equal(best("the receipt is wrong and I don't know why"), "src/store.js#save");
        assert.equal(best("why is the reciept empty"), "src/store.js#save");
        assert.deepEqual(rankIn("`reciept`"), [], "a name written as code is meant as written");
    });

    it("finds a function named like an everyday word", async () => {
        write("src/tracing.js", "export function trace(span) {\n    return span.id;\n}\n");
        await buildGraph(repo, { graphOnly: true });
        for (const question of ["trace", "trace()", "how does trace work", "what is `trace` for"]) {
            assert.match(explore(repo, question).text, /1: export function trace/, question);
        }
    });

    it("knows a common noun from the everyday words around it", async () => {
        const nouns = [
            "User",
            "Project",
            "Person",
            "Invoice",
            "Order",
            "Ticket",
            "Account",
            "Path",
            "Trace",
            "Part",
            "Include",
        ];
        for (const noun of nouns)
            write(
                `src/${noun.toLowerCase()}s.js`,
                `export function create${noun}(input) {\n    return { ...input };\n}\n\nexport function delete${noun}(id) {\n    return id;\n}\n`,
            );
        await buildGraph(repo, { graphOnly: true });
        for (const [question, name] of [
            ["how is a user created", "createUser"],
            ["who creates users", "createUser"],
            ["how is a project deleted", "deleteProject"],
            ["where is a person deleted", "deletePerson"],
            ["how is a path created", "createPath"],
            ["how are traces created", "createTrace"],
            ["how is a part created", "createPart"],
            ["where is an include deleted", "deleteInclude"],
        ])
            assert.equal(best(question)?.split("#")[1], name, question);
    });

    it("says which word it read as a typo, and is not sure when nothing else matches", async () => {
        write("src/plugins.js", "export function unloadPlugin(plugin) {\n    return plugin.stop();\n}\n");
        await buildGraph(repo, { graphOnly: true });
        const answer = explore(repo, "where do we upload it");
        assert.match(answer.text, /"upload".*"unload"/);
        assert.equal(answer.confident, false);
        assert.ok(explore(repo, "which plugin do we upload").confident);
        write("src/orbit.js", "export function nbody(planets) {\n    return planets;\n}\n");
        await buildGraph(repo, { graphOnly: true });
        assert.doesNotMatch(explore(repo, "why can nobody unload a plugin").text, /typo/);
    });

    it("scans every file for a method named like a very common word", async () => {
        for (let i = 0; i < 20; i++) write(`src/part${i}.js`, `export const part${i} = ${i};\n`);
        write("src/client.js", "export function connect(service) {\n    service.use(1); service.get(2);\n}\n");
        await buildGraph(repo, { graphOnly: true });
        const files = loadGraphCached(outDir()).nodes.filter((node) => node.id === node.path);
        for (const name of ["use", "get"])
            assert.ok(
                filesUsingName(files, name, outDir()).some(({ path }) => path === "src/client.js"),
                name,
            );
    });

    it("scans a file for a name when part of its text is not indexed", async () => {
        for (let i = 0; i < 16; i++) write(`src/part${i}.js`, `export const part${i} = ${i};\n`);
        write("src/long.js", `export function build(db) {\n    db.run("${"x ".repeat(1200)}"); db.reducers(1);\n}\n`);
        write("src/fixtures/seed.js", "export function seed(db) {\n    db.reducers(2);\n}\n");
        await buildGraph(repo, { graphOnly: true });
        const files = loadGraphCached(outDir()).nodes.filter((node) => node.id === node.path);
        assert.deepEqual(
            filesUsingName(files, "reducers", outDir())
                .map(({ path }) => path)
                .sort(),
            ["src/fixtures/seed.js", "src/long.js"],
        );
    });

    it("reads a long run of letters and digits quickly", () => {
        const start = performance.now();
        wordsOfFile(
            [{ id: "a.js", path: "a.js", span: "L1-L200", kind: "file" }],
            `"${"0a1b2c3d".repeat(230)}"\n`.repeat(200),
        );
        wordsOfFile(
            [{ id: "a.js", path: "a.js", span: "L1-L200", kind: "file" }],
            `"${"GATTACA".repeat(260)}"\n`.repeat(200),
        );
        assert.ok(performance.now() - start < 400, `${performance.now() - start} ms`);
    });

    it("asks for a build when the word index is missing", async () => {
        await buildGraph(repo, { graphOnly: true, exportWiring: true });
        const store = openSqliteStore(outDir(), { create: true });
        store.db.exec(
            "UPDATE meta SET value = '5' WHERE key = 'schema_version'; DROP TABLE search_docs; DROP TABLE search_terms;",
        );
        closeSqliteStores();
        assert.match(explore(repo, "receipt").text, /plexer build/);
        assert.equal(filesUsingName(Array(20).fill({ path: "src/store.js" }), "save", outDir()).length, 20);
    });

    it("counts the lines of a method for the method, not for its class", async () => {
        await buildGraph(repo, { graphOnly: true });
        assert.match(best("job"), /push/);
        assert.match(best("capacity"), /Queue/);
    });

    it("ranks the same after an edit, a deletion and a new file as after a full build", async () => {
        await buildGraph(repo, { graphOnly: true });
        write("src/store.js", "export function save(item) {\n    const voucher = item.id;\n    return voucher;\n}\n");
        unlinkSync(join(repo, "src/tax.js"));
        write(
            "src/mail.js",
            'import { save } from "./store.js";\nexport function deliver(letter) {\n    return save(letter);\n}\n',
        );
        await buildGraph(repo, { graphOnly: true });
        const questions = ["voucher", "save a letter", "queue push job", "receipt", "cents"];
        const updated = questions.map(rankIn);
        assert.equal(updated[0][0][0], "src/store.js#save");
        assert.deepEqual([updated[3], updated[4]], [[], []]);
        closeSqliteStores();
        rmSync(outDir(), { recursive: true });
        await buildGraph(repo, { graphOnly: true });
        assert.deepEqual(updated, questions.map(rankIn));
    });

    it("keeps its order through many edits", async () => {
        await buildGraph(repo, { graphOnly: true });
        const store = openSqliteStore(outDir(), { create: true }),
            before = rankIn("save the receipt of a job");
        const files = ["src/store.js", "src/tax.js", "src/queue.js"].map((path) => [
            path,
            prepareStmt(store, "SELECT * FROM search_docs WHERE path = ?").all(path),
        ]);
        const graph = loadGraphCached(outDir());
        const words = (path) => [
            path,
            wordsOfFile(
                graph.nodes.filter((node) => node.path === path),
                { "src/store.js": "x" }[path] ?? "y",
            ),
        ];
        withSqliteTransaction(store, () => {
            for (let i = 0; i < 12; i++) updateSearchIndex(store, ["src/tax.js"], [words("src/tax.js")]);
        });
        assert.ok(
            prepareStmt(store, "SELECT MAX(id) AS id FROM search_docs").get().id < 20,
            "numbers are given out again",
        );
        assert.equal(
            prepareStmt(store, "SELECT COUNT(*) AS n FROM search_docs WHERE path = ?").get("src/tax.js").n,
            files[1][1].length,
        );
        assert.deepEqual(
            rankIn("save the receipt of a job").map(([id]) => id),
            before.map(([id]) => id),
        );
    });

    it("holds more than 128 symbols and weights", () => {
        const nodes = Array.from({ length: 300 }, (_, i) => ({
            id: `a.js#f${i}`,
            path: "a.js",
            name: `f${i}`,
            kind: "function",
            span: `L${i + 1}-L${i + 1}`,
        }));
        const source = nodes.map((_, i) => (i === 299 ? "needle ".repeat(200) : "needle")).join("\n");
        const store = openSqliteStore(outDir(), { create: true });
        withSqliteTransaction(store, () => {
            writeSearchIndex(store, [["a.js", wordsOfFile(nodes, source)]]);
            setSqliteMeta(store, "search_ready", "1");
        });
        const nodeById = new Map(nodes.map((node) => [node.id, node]));
        const { ranked } = rank(outDir(), "needle", {
            idx: { inEdges: new Map(), outEdges: new Map() },
            nodeOf: (id) => nodeById.get(id),
        });
        assert.equal(ranked.length, 300);
        assert.equal(ranked[0].node.id, "a.js#f299");
    });

    it("focuses the named bonus when a question qualifies a shared method name", async () => {
        write(
            "src/alpha.js",
            "export class AlphaCache {\n    empty() {\n        return { kind: 'alpha', items: [] };\n    }\n}\n",
        );
        write(
            "src/beta.js",
            "export class BetaCache {\n    empty() {\n        return { kind: 'beta', items: [] };\n    }\n}\n",
        );
        await buildGraph(repo, { graphOnly: true });
        assert.equal(best("how does `BetaCache.empty` construct its value"), "src/beta.js#BetaCache.empty");
        assert.equal(best("why does `AlphaCache::empty` return an empty list"), "src/alpha.js#AlphaCache.empty");
    });

    it("does not let typo-guessed words push an unrelated query over the relevance threshold", async () => {
        write("src/invoke.js", "export function invokeList(items) {\n    return items.slice();\n}\n");
        await buildGraph(repo, { graphOnly: true });
        const result = explore(repo, "Why do refunds show up twice in the invoice list?");
        assert.equal(result.confident, false);
        assert.doesNotMatch(result.text, /src\/invoke\.js/);
    });

    it("downweights examples, benchmarks, and inline test functions unless asked for", async () => {
        write(
            "src/router.js",
            [
                "export function matchRoute(path) {",
                "    return path.split('/');",
                "}",
                "export function test_match_route() {",
                "    return matchRoute('/a/b') && matchRoute('/c/d') && matchRoute('/e/f');",
                "}",
            ].join("\n"),
        );
        write(
            "_examples/demo/main.js",
            "export function matchRouteDemo(path) {\n    return path.split('/') && path.split('/');\n}\n",
        );
        await buildGraph(repo, { graphOnly: true });
        assert.equal(best("how are routes matched"), "src/router.js#matchRoute");
    });

    it("handles prose contractions, unit/example literals, and declaration-intent queries without penalizing targets", async () => {
        write(
            "src/latency.js",
            [
                "export function formatElapsed(ms) {",
                "    // round elapsed request log seconds",
                "    return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;",
                "}",
            ].join("\n"),
        );
        write(
            "src/modes.ts",
            [
                "export enum DispatchMode { Normal, Compact, Json }",
                "export function runDispatch(mode: DispatchMode) {",
                "    return mode === DispatchMode.Normal ? 'normal' : 'other';",
                "}",
            ].join("\n"),
        );
        await buildGraph(repo, { graphOnly: true });

        const elapsed = explore(
            repo,
            "The request log rounds everything above a second so 1.1s and 1.4s look identical; dont drop decimals",
        );
        assert.equal(elapsed.confident, true);
        assert.match(elapsed.text, /formatElapsed/);

        const enumRank = rankPlaces(repo, "which enum has an entry for normal compact and json dispatch");
        const enumIdx = enumRank.ranked.findIndex((r) => r.node.name === "DispatchMode");
        assert.ok(enumIdx >= 0 && enumIdx <= 1, `expected DispatchMode near top, got rank ${enumIdx}`);
    });

    it("keeps type queries focused on type declarations without hoisting container classes or misreading exception flow", async () => {
        write(
            "src/view-types.ts",
            [
                "export type WidgetReturn = string | [string, number];",
                "export class WidgetPanel {",
                "    renderWidget(value: WidgetReturn) { return value; }",
                "    formatWidget(value: WidgetReturn) { return String(value); }",
                "}",
            ].join("\n"),
        );
        write(
            "src/errors.ts",
            [
                "export class GatewayException extends Error {",
                "    status = 500;",
                "}",
                "export function routeGatewayError(err: unknown) {",
                "    // nested handler catches the exception from the sub-router",
                "    return err instanceof GatewayException ? err.status : 500;",
                "}",
            ].join("\n"),
        );
        await buildGraph(repo, { graphOnly: true });

        const typeRank = rankPlaces(repo, "is there a ready-made type for widget return values");
        const typeIdx = typeRank.ranked.findIndex((r) => r.node.name === "WidgetReturn");
        const classIdx = typeRank.ranked.findIndex((r) => r.node.name === "WidgetPanel");
        assert.ok(typeIdx >= 0 && (classIdx < 0 || typeIdx < classIdx), "type alias must outrank container class");

        const excFlow = rankPlaces(repo, "which sub-router handler gets the exception when a gateway page fails");
        assert.equal(excFlow.ranked[0]?.node.name, "routeGatewayError");
    });
});
