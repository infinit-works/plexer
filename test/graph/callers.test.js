import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { callersJson, findCallers, formatCallers } from "../../src/graph/callers.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { fileReader } from "../../src/util/spans.js";

const FILES = {
    "src/reply.ts": `export class Reply {
    json(data: unknown): string { return JSON.stringify(data); }
}
export interface Sender { deliver(text: string): void }
export class MailSender implements Sender { deliver(text: string): void { console.log(text); } }
`,
    "src/handlers.ts": `import { Reply, Sender } from './reply.js';
const TYPES = [['application/json', false]];
export function list(reply: Reply): string {
    const kind = 'json';
    if (!TYPES.length) return reply.json([]);
    return reply.json({ kind });
}
export function detail(reply: Reply): string {
    return list(reply);
}
export function send(sender: Sender): void { sender.deliver('hi'); }
`,
    "src/loose.js": "export function other(thing) {\n    // thing.json(0)\n    return thing.json(1);\n}\n",
    "src/lonely.ts": "export function lonely(): number { return 1; }\n",
    "test/reply.test.ts": "import { Reply } from '../src/reply.js';\ntest('json', () => { new Reply().json(1); });\n",
    "test/mail.test.ts": "import { MailSender } from '../src/reply.js';\ntest('mail', () => { new MailSender(); });\n",
    ...Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
            `src/pages/page${i}.ts`,
            `import { lonelyHub } from '../hub.js';\nexport function page${i}(): number {\n    return lonelyHub(${i});\n}\n`,
        ]),
    ),
    "src/hub.ts": "export function lonelyHub(n: number): number {\n    return n;\n}\n",
};

describe("who uses a symbol", () => {
    let repo, graph, read;
    const find = (query, options = {}) =>
        findCallers(graph, read, [query].flat(), { contextDir: join(repo, "plexer"), ...options });
    const text = (query, options = {}, shown = {}) =>
        formatCallers(find(query, options), read, { direction: options.direction, ...shown });
    before(async () => {
        repo = mkdtempSync(join(tmpdir(), "plexer-callers-"));
        for (const [path, content] of Object.entries(FILES)) {
            mkdirSync(dirname(join(repo, path)), { recursive: true });
            writeFileSync(join(repo, path), content);
        }
        await buildGraph(repo, { graphOnly: true });
        graph = loadGraphCached(join(repo, "plexer"));
        read = fileReader(repo);
    });
    after(() => {
        closeSqliteStores(join(repo, "plexer"));
        rmSync(repo, { recursive: true, force: true });
    });

    it("quotes the lines that hold the call, not other lines with the same word", () => {
        const answer = text("Reply.json", {}, { source: false });
        assert.match(
            answer,
            /← src\/handlers\.ts:5,6 · list \(calls\)\n {4}5: if \(!TYPES\.length\) return reply\.json\(\[\]\);\n {4}6: return reply\.json\(\{ kind \}\);/,
        );
        assert.doesNotMatch(answer, /const kind|application\/json/);
    });

    it("shows short users whole when there is room", () => {
        assert.match(text("Reply.json"), /← list \(calls\) — src\/handlers\.ts:L3-L7\n3: export function list/);
    });

    it("says which links are guesses", () => {
        const id = find("Reply.json")[0].symbol.id,
            links = graph._inEdges.get(id).map((edge) => ({ ...edge, confidence: "inferred" }));
        const guess = Object.create(graph, { _inEdges: { value: new Map(graph._inEdges).set(id, links) } });
        const answer = formatCallers(findCallers(guess, read, ["Reply.json"]), read, { source: false });
        assert.match(answer, /list \(calls, a guess\)/);
        assert.doesNotMatch(text("Reply.json"), /a guess/);
    });

    it("lists calls on an unknown object as places to check, without comments", () => {
        const [entry] = find("Reply.json");
        assert.deepEqual(
            entry.possible.map(({ path, line }) => `${path}:${line}`),
            ["src/loose.js:3"],
        );
        assert.match(
            text("Reply.json"),
            /The same name, but not linked:\n\? src\/loose\.js:3 · other: return thing\.json\(1\);/,
        );
    });

    it("names the step and the symbol in between", () => {
        assert.match(
            text("Reply.json", { depth: 2 }, { source: false }),
            /detail \(calls list, step 2\): return list\(reply\);/,
        );
    });

    it("mentions callers through an interface and lists them with all links", () => {
        assert.match(
            text("MailSender.deliver"),
            /1 more may call it through an interface: `plexer callers deliver --all`/,
        );
        assert.match(text("MailSender.deliver", { confidence: "all" }), /send \(calls, through an interface\)/);
    });

    it("separates tests of the file from tests that use the symbol", () => {
        assert.match(text("Reply.json"), /Tests of the same file: test\/mail\.test\.ts$/m);
    });

    it("says in one line that nothing uses a symbol", () => {
        assert.match(text("lonely"), /\nNo callers in the index\.\n$/);
    });

    it("keeps to its budget and says what is left out", () => {
        const answer = text("lonelyHub", {}, { budgetBytes: 1500 });
        assert.ok(Buffer.byteLength(answer) <= 1700, `${Buffer.byteLength(answer)} bytes`);
        assert.match(answer, /… \d+ more in src\/pages\//);
        assert.match(text("lonelyHub", { limit: 2 }), /… more than 2 callers, the rest is left out/);
    });

    it("suggests a name for a typing mistake", () => {
        assert.match(text("lonelyHubb"), /no symbol "lonelyHubb" in the index — did you mean: .*lonelyHub/);
    });

    it("has the lines and the certainty of a link in its data", () => {
        const { hits, unlinkedCallSites } = callersJson(find("Reply.json")[0], "api/");
        const list = hits.find(({ name }) => name === "list");
        assert.deepEqual([list.path, list.sites, list.confidence], ["api/src/handlers.ts", [5, 6], "extracted"]);
        assert.equal(unlinkedCallSites[0].path, "api/src/loose.js");
    });
});
