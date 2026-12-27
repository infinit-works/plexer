/** What the text of a code file says about files, routes, events, settings, tables, and texts. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionsIn } from "../../src/graph/code-mentions.js";

const CASES = {
    nothing: ["a.js", "export const add = (a, b) => a + b;\n", null],
    "files that code reads": [
        "a.js",
        'const DATA_FILE = "data/users.json";\nreadFileSync(DATA_FILE);\nreaddirSync("migrations");\nreadFileSync("/etc/hosts");\n',
        {
            known: [["DATA_FILE", "data/users.json"]],
            paths: [
                { line: 2, raw: "data/users.json", refKind: "code_io", allowDir: false },
                { line: 3, raw: "migrations", refKind: "code_dir_io", allowDir: true },
            ],
        },
    ],
    "what comments point to": [
        "a.js",
        '/**\n * @see docs/guide.md\n * {@link Store.save}\n */\nconst text = "@see docs/other.md";\n',
        {
            known: [["text", "@see docs/other.md"]],
            paths: [
                { line: 2, raw: "docs/guide.md", refKind: "doc_comment" },
                { line: 3, raw: "Store.save", refKind: "doc_comment", isSymbol: true },
            ],
        },
    ],
    "routes, with a prefix from another file": [
        "a.js",
        'import { PREFIX } from "./names.js";\napp.get(`/users/:id`, show);\nfetch(`${PREFIX}/users`, { method: "POST" });\nfetch(unknown);\n',
        {
            imports: [["./names.js", [["PREFIX", "PREFIX"]]]],
            routes: [["/users/:id", ["GET"]]],
            calls: [[3, { of: "`${PREFIX}/users`" }, "POST"]],
        },
    ],
    "a route that is served is said once": [
        "a.py",
        '@app.route("/users", methods=["GET"])\n@app.route("/users", methods=["GET"])\n',
        { routes: [["/users", ["GET"]]] },
    ],
    "events, without the usual ones": [
        "a.js",
        'bus.emit("order.paid");\nqueue.add("mail:send");\nseen.add("mail:send");\nbus.on("order.paid", pay);\nsocket.on("close", end);\n',
        {
            sent: [
                [1, "order.paid"],
                [2, "mail:send"],
            ],
            awaited: ["order.paid"],
        },
    ],
    "environment variables, without the usual ones": [
        "a.py",
        'KEY = "STORE_REGION"\nos.environ["STORE_URL"]\nos.getenv(KEY)\nos.getenv("DATABASE_URL")\n',
        {
            known: [["KEY", "STORE_REGION"]],
            variables: ["STORE_URL", { of: "KEY" }],
        },
    ],
    tables: ["a.py", 'db.execute("SELECT id FROM invoices")\n', { tables: [[1, "invoices"]] }],
    "flags, texts, and schemas": [
        "a.js",
        'parse("--dry-run", "--help");\nt("cart.empty");\nload("schemas/order.schema.json");\n',
        {
            flags: ["--dry-run"],
            texts: [[2, "cart.empty"]],
            schemas: [[3, "schemas/order.schema.json"]],
        },
    ],
    "parts of a page": [
        "a.js",
        'document.getElementById("cart-total");\nbutton.dataset.itemId;\n',
        {
            anchors: [
                [1, "cart-total", "html_id_mount"],
                [2, "data-item-id", "html_dataset_mount"],
            ],
        },
    ],
};

for (const [name, [path, text, expected]] of Object.entries(CASES))
    test(name, () => assert.deepEqual(mentionsIn(path, text), expected));
