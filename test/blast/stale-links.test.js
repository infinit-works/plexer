import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { collectCoupledArtifacts } from "../../src/hooks/engine/drift-links.js";
import { contextDirFor } from "../../src/util/paths.js";
import { makeRepo } from "../helpers/hook-repo.js";

const CLI =
    'export function main(argv) {\n    const strict = argv.includes("--strict-audit");\n    return strict;\n}\n';
const OLD_FLAG = '"--strict-audit"',
    NEW_FLAG = '"--strict-mode"';
const README = "# Checker\n\n## Usage\n\nRun `node scripts/check.js --strict-audit` before a release.\n";
const workflow = (command) =>
    `name: CI\non: [push]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${command}\n`;
const PLAIN = workflow("node scripts/check.js"),
    STRICT = workflow("node scripts/check.js --strict-audit");

const PRICE =
    "const tax = 0;\nfunction round(base) {\n    return base + tax;\n}\nexport function cost(base) {\n    return round(base) + tax;\n}\n";
const BUYER = 'import { cost } from "./price.js";\nconsole.log(cost(2));\n';

const ROUTES = 'export function register(app) {\n    app.post("/api/orders", (req, res) => res.json({}));\n}\n';
const client = (path) =>
    `import axios from "axios";\nexport function create(body) {\n    return axios.post("${path}", body);\n}\n`;
const OPENAPI = "openapi: 3.0.0\npaths:\n  /api/orders:\n    post:\n      summary: Create order\n";

describe("reports what an edit left stale", () => {
    test("a stale workflow is reported when it is the only one", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT });
        assert.equal(
            repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG),
            "⚠ stale: .github/workflows/d.yml:L7 still uses --strict-audit",
        );
    });

    test("a single Edit that changes a signature is reported", async (t) => {
        const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": BUYER });
        assert.match(repo.edit("price.js", "cost(base) {", "cost(base, tax) {"), /contract break: cost .*buyer\.js:L2/);
    });

    test("a single Edit that renames an export is reported", async (t) => {
        const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": BUYER });
        assert.match(repo.edit("price.js", "function cost", "function price"), /contract break: cost .*buyer\.js:L2/);
    });

    test("Antigravity is asked to continue when a caller is still broken", async (t) => {
        const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": BUYER });
        const decision = JSON.parse(repo.agyEditAndStop("price.js", "cost(base) {", "cost(base, tax) {"));
        assert.equal(decision.decision, "continue");
        assert.match(decision.reason, /buyer\.js:L2/);
    });

    for (const [file, text] of [
        ["src/client.js", client("/api/orders")],
        ["openapi.yaml", OPENAPI],
    ]) {
        test(`a renamed route is reported for ${file}`, async (t) => {
            const repo = await makeRepo(t, { "src/routes.js": ROUTES, [file]: text });
            const note = repo.edit("src/routes.js", '"/api/orders"', '"/api/purchases"');
            assert.match(note, new RegExp(`stale: ${file}:L3 still uses /api/orders`));
        });
    }

    test("a renamed route is reported when the router file holds the full path", async (t) => {
        const repo = await makeRepo(t, {
            "src/orders.js":
                'import { Router } from "express";\nexport const router = Router();\nrouter.post("/api/v2/orders", (req, res) => res.json({}));\n',
            "src/client.js": client("/api/v2/orders"),
        });
        assert.match(
            repo.edit("src/orders.js", '"/api/v2/orders"', '"/api/v2/purchases"'),
            /stale: src\/client\.js:L3 still uses \/api\/v2\/orders/,
        );
    });

    test("a removed flag names the README when it is the first edit", async (t) => {
        const repo = await makeRepo(t, {
            "scripts/check.js": CLI,
            "README.md": README,
            ".github/workflows/d.yml": PLAIN,
        });
        assert.match(repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG), /README\.md/);
    });

    test("a removed flag names the workflow when the first edit is a shell command", async (t) => {
        const repo = await makeRepo(
            t,
            { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT },
            { commit: true },
        );
        assert.match(repo.sed("scripts/check.js", OLD_FLAG, NEW_FLAG), /d\.yml/);
    });
});

describe("reports it on every edit path", () => {
    test("a stale workflow is reported beside other workflows", async (t) => {
        const repo = await makeRepo(t, {
            "scripts/check.js": CLI,
            ".github/workflows/a.yml": PLAIN,
            ".github/workflows/b.yml": PLAIN,
            ".github/workflows/c.yml": PLAIN,
            ".github/workflows/d.yml": STRICT,
        });
        assert.match(repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG), /d\.yml.*--strict-audit/);
    });

    test("Claude Code is told at the end of a turn that a caller is still broken", async (t) => {
        const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": BUYER });
        assert.match(repo.edit("price.js", "cost(base) {", "cost(base, tax) {"), /contract break/);
        assert.match(repo.stop(), /buyer\.js:L2/);
    });

    test("Write reports a caller broken by a new signature", async (t) => {
        const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": BUYER });
        const note = repo.write("price.js", PRICE.replace("cost(base) {", "cost(base, tax) {"));
        assert.match(note, /contract break: cost .*buyer\.js:L2/);
    });

    test("Write reports a workflow that still uses a removed flag", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT });
        assert.match(repo.write("scripts/check.js", CLI.replace(OLD_FLAG, NEW_FLAG)), /d\.yml.*--strict-audit/);
    });

    test("replace_all reports a renamed export", async (t) => {
        const repo = await makeRepo(t, {
            "price.js":
                "const half = (n) => cost(n) / 2;\nexport function cost(base) {\n    return base;\n}\nexport { half };\n",
            "buyer.js": BUYER,
        });
        assert.match(repo.edit("price.js", "cost", "price", { all: true }), /contract break: cost .*buyer\.js:L2/);
    });

    test("replace_all reports a changed signature", async (t) => {
        const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": BUYER });
        assert.match(
            repo.edit("price.js", "(base) {", "(base, tax) {", { all: true }),
            /contract break: cost .*buyer\.js:L2/,
        );
    });

    test("a body-only edit does not say a linked workflow will break", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT });
        assert.doesNotMatch(repo.edit("scripts/check.js", "return strict;", "return Boolean(strict);"), /WILL BREAK/);
    });

    test("a workflow linked through a second file is not said to break", async (t) => {
        const repo = await makeRepo(t, {
            "scripts/check.js": 'import { scan } from "../src/scan.js";\nscan(1);\n',
            "src/scan.js": "export function scan(x) {\n    return x;\n}\n",
            ".github/workflows/d.yml": PLAIN,
        });
        const links = collectCoupledArtifacts(loadGraphCached(contextDirFor(repo.root)), ["src/scan.js"]);
        assert.deepEqual(
            links.map((link) => [link.path, link.hop]),
            [[".github/workflows/d.yml", 2]],
        );
        assert.doesNotMatch(repo.edit("src/scan.js", "return x;", "return x + 0;"), /WILL BREAK/);
    });

    for (const [file, text] of [
        ["src/client.js", client("/api/orders")],
        ["openapi.yaml", OPENAPI],
    ]) {
        test(`a changed HTTP method is reported for ${file}`, async (t) => {
            const repo = await makeRepo(t, { "src/routes.js": ROUTES, [file]: text });
            const note = repo.edit("src/routes.js", "app.post(", "app.put(");
            assert.match(note, new RegExp(`stale: ${file}:L\\d still uses POST /api/orders`));
        });
    }

    test("a renamed route in a mounted router is reported for the client", async (t) => {
        const repo = await makeRepo(t, {
            "src/app.js":
                'import express from "express";\nimport { router } from "./orders.js";\nconst app = express();\napp.use("/api/v2", router);\n',
            "src/orders.js":
                'import { Router } from "express";\nexport const router = Router();\nrouter.post("/orders", (req, res) => res.json({}));\n',
            "src/client.js": client("/api/v2/orders"),
        });
        assert.match(
            repo.edit("src/orders.js", '"/orders"', '"/purchases"'),
            /stale: src\/client\.js:L3 still uses \/api\/v2\/orders/,
        );
    });

    test("a removed flag is reported with the README line that still shows it", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, "README.md": README });
        const note = repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG);
        assert.equal(note, "⚠ stale: README.md:L5 still uses --strict-audit");
    });

    test("a removed flag names the README after an earlier harmless edit", async (t) => {
        const repo = await makeRepo(t, {
            "scripts/check.js": CLI,
            "README.md": README,
            ".github/workflows/d.yml": PLAIN,
        });
        repo.edit("scripts/check.js", "return strict;", "return Boolean(strict);");
        assert.match(repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG), /README\.md/);
    });

    test("a shell edit that removes a flag names the workflow after an earlier harmless edit", async (t) => {
        const repo = await makeRepo(
            t,
            { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT },
            { commit: true },
        );
        repo.sed("scripts/check.js", "return strict;", "return Boolean(strict);");
        assert.match(repo.sed("scripts/check.js", OLD_FLAG, NEW_FLAG), /d\.yml/);
    });
});

describe("at the end of a turn", () => {
    test("Claude Code gets one extra turn for a stale workflow, then no more", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT });
        repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG);
        const first = JSON.parse(repo.stop());
        assert.equal(first.decision, "block");
        assert.match(first.reason, /d\.yml:L7 still uses --strict-audit/);
        assert.equal(repo.stop({ stop_hook_active: true }), "");
        assert.equal(repo.stop(), "");
    });

    test("a workflow fixed in the same turn costs nothing", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT });
        repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG);
        writeFileSync(join(repo.root, ".github/workflows/d.yml"), workflow("node scripts/check.js --strict-mode"));
        assert.equal(repo.stop(), "");
    });

    test("a stale doc is mentioned but never costs a turn", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, "README.md": README });
        assert.match(repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG), /README\.md:L5/);
        assert.equal(repo.stop(), "");
    });
});

test("reports a removed export called through a namespace import", async (t) => {
    const repo = await makeRepo(t, {
        "price.js": PRICE,
        "buyer.js": 'import * as pricing from "./price.js";\nexport const buy = () => pricing.cost(1);\n',
    });
    assert.match(repo.edit("price.js", "cost(base) {", "total(base) {"), /cost is gone -> .*buyer\.js:L2/);
});

test("reports a removed export called after a keyword", async (t) => {
    const repo = await makeRepo(t, {
        "price.js": PRICE,
        "buyer.js": 'import { cost } from "./price.js";\nexport function buy() {\n    return cost(1);\n}\n',
    });
    assert.match(repo.edit("price.js", "cost(base) {", "total(base) {"), /cost is gone -> .*buyer\.js:L3/);
});

describe("stays quiet without proof", () => {
    const noStale = (note) => assert.doesNotMatch(note, /⚠/);

    test("another program in the same workflow has a flag of the same name", async (t) => {
        const both =
            "name: CI\non: [push]\njobs:\n  check:\n    steps:\n      - run: node scripts/check.js && npx eslint --strict-audit src\n";
        const repo = await makeRepo(t, {
            "scripts/check.js": CLI,
            ".github/workflows/d.yml": both,
            "README.md": "# Checker\n\n`node scripts/check.js`, then `other --strict-audit`; done\n",
        });
        noStale(repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG));
        assert.equal(repo.stop(), "");
    });

    test("the flag moved into a module the file now imports", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT });
        writeFileSync(
            join(repo.root, "scripts/flags.js"),
            'export const strict = (argv) => argv.includes("--strict-audit");\n',
        );
        noStale(
            repo.write(
                "scripts/check.js",
                'import { strict } from "./flags.js";\nexport const main = (argv) => strict(argv);\n',
            ),
        );
        assert.equal(repo.stop(), "");
    });

    test("the module it moved to is not written yet", async (t) => {
        const repo = await makeRepo(t, { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT });
        noStale(
            repo.write(
                "scripts/check.js",
                'import { strict } from "./flags.js";\nexport const main = (argv) => strict(argv);\n',
            ),
        );
        writeFileSync(join(repo.root, "scripts/flags.js"), "export const strict = () => false;\n");
        assert.match(repo.stop(), /d\.yml:L7 still uses --strict-audit/);
    });

    test("a new parameter is optional", async (t) => {
        const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": BUYER });
        noStale(repo.edit("price.js", "cost(base) {", "cost(base, tax = 0) {"));
    });

    test("the route now answers both methods", async (t) => {
        const repo = await makeRepo(t, { "src/routes.js": ROUTES, "src/client.js": client("/api/orders") });
        noStale(repo.edit("src/routes.js", "    app.post(", '    app.put("/api/orders", put);\n    app.post('));
    });

    test("the client sets its method from a variable", async (t) => {
        const get = ROUTES.replace("app.post", "app.get");
        const caller = 'export const call = (method) =>\n    fetch("/api/orders", { method });\n';
        const repo = await makeRepo(t, { "src/routes.js": get, "src/client.js": caller });
        noStale(repo.edit("src/routes.js", "app.get(", "app.put("));
    });

    test("the doc was updated first", async (t) => {
        const repo = await makeRepo(t, {
            "scripts/check.js": CLI,
            "README.md": README.replace("--strict-audit", "--strict-mode"),
        });
        noStale(repo.edit("scripts/check.js", OLD_FLAG, NEW_FLAG));
    });

    test("a regex holds a brace before the exports", async (t) => {
        const lib = 'const OPEN = /[{"]/;\nexport function price(n) { return OPEN.test(n); }\n';
        const repo = await makeRepo(t, {
            "price.js": `export function price(n) { return n; }\n`,
            "buyer.js": 'import { price } from "./price.js";\nexport const buy = () => price(1);\n',
        });
        assert.doesNotMatch(repo.write("price.js", lib), /contract break/);
    });

    test("a call goes through an object that is not the edited file", async (t) => {
        const repo = await makeRepo(t, {
            "app.js": 'import { register } from "./panel.js";\nexport function rebuild() {}\nregister({ rebuild });\n',
            "panel.js":
                "let actions = { rebuild: () => {} };\nexport function register(hooks) { actions = { ...actions, ...hooks }; }\nexport function refresh() {\n    actions.rebuild();\n}\n",
        });
        assert.doesNotMatch(repo.edit("app.js", "export function rebuild", "function rebuild"), /contract break/);
    });

    test("a removed export shares its name with a workflow job", async (t) => {
        const repo = await makeRepo(t, {
            "scripts/check.js": "export function check() {}\nexport function main() {}\n",
            ".github/workflows/d.yml": PLAIN,
        });
        noStale(repo.edit("scripts/check.js", "export function check() {}\n", ""));
    });
});

const compose = (api, more = "") => `services:\n  api:\n    image: node:22\n${api}${more}`;
const step = (name) => `${workflow("node src/db.js")}        env:\n          ${name}: x\n`;
const SERVER = 'const listen = process.argv.includes("--port");\nconsole.log(listen);\n';
const ARGPARSE = 'import argparse\np = argparse.ArgumentParser()\np.add_argument("--name")\nprint(p.parse_args())\n';
const python = (path) => `import requests\ndef create(body):\n    return requests.post("${path}", json=body)\n`;
const HANDLED =
    'import { create } from "./handlers.js";\nexport function register(app) {\n    app.post("/api/orders", create);\n}\n';
const OLD_ROUTE = 'app.post("/api/orders", create);';
const FASTAPI =
    'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.post("/api/orders")\ndef create(body: dict):\n    return body\n';
const routerFile = (path) =>
    `import { Router } from "express";\nexport const router = Router();\nrouter.post("${path}", (req, res) => res.json({}));\n`;
const appFile = (use) =>
    `import express from "express";\nimport { router } from "./orders.js";\nexport const app = express();\n${use}\n`;
const HOME = 'export const title = "Home";\nexport default function Home() {\n    return null;\n}\n';

/** Runs each case as [name, files, edit, expected]. Without an expected line, the edit and the turn end must stay silent. */
function cases(list) {
    for (const [name, files, act, expected] of list) {
        test(name, async (t) => {
            const repo = await makeRepo(t, files);
            const note = act(repo);
            if (expected) return assert.match(note, expected);
            assert.doesNotMatch(note, /⚠/);
            assert.equal(repo.stop(), "");
        });
    }
}

describe("a removed flag", () => {
    const dropFlag = (repo) => repo.edit("scripts/check.js", 'argv.includes("--strict-audit")', "true");
    const dropPort = (repo) => repo.edit("server.js", 'process.argv.includes("--port")', "3000");
    const dropName = (file) => (repo) => repo.edit(file, 'p.add_argument("--name")\n', "");
    cases([
        [
            "still works through parseArgs",
            { "scripts/check.js": CLI, ".github/workflows/d.yml": STRICT },
            (repo) =>
                repo.write(
                    "scripts/check.js",
                    'import { parseArgs } from "node:util";\nconst { values } = parseArgs({ options: { "strict-audit": { type: "boolean" } } });\nconsole.log(values);\n',
                ),
        ],
        [
            "still works through typer",
            {
                "sync.py": 'import sys\ndry_run = "--dry-run" in sys.argv\nprint(dry_run)\n',
                ".github/workflows/d.yml": workflow("python sync.py --dry-run"),
            },
            (repo) =>
                repo.write(
                    "sync.py",
                    "import typer\ndef main(dry_run: bool = False):\n    print(dry_run)\ntyper.run(main)\n",
                ),
        ],
        [
            "is renamed while a variable keeps its name",
            {
                "server.js": SERVER.replaceAll("listen", "port"),
                ".github/workflows/d.yml": workflow("node server.js --port 1"),
            },
            (repo) => repo.edit("server.js", '"--port"', '"--socket"'),
            /d\.yml:L7 still uses --port/,
        ],
        [
            "belongs to node itself",
            {
                "server.js": SERVER.replace("--port", "--watch"),
                "package.json": '{\n  "scripts": {\n    "dev": "node --watch server.js"\n  }\n}\n',
            },
            (repo) => repo.edit("server.js", 'process.argv.includes("--watch")', "false"),
        ],
        [
            "follows the file in an npm script",
            {
                "server.js": SERVER,
                "package.json": '{\n  "scripts": {\n    "dev": "node --watch server.js --port 1"\n  }\n}\n',
            },
            dropPort,
            /package\.json:L3 still uses --port/,
        ],
        [
            "belongs to another npm script",
            {
                "scripts/check.js": CLI,
                "package.json":
                    '{\n  "scripts": {\n    "check": "node scripts/check.js",\n    "check:types": "tsc"\n  }\n}\n',
                ".github/workflows/d.yml": workflow("npm run check:types -- --strict-audit && node scripts/check.js"),
            },
            dropFlag,
        ],
        [
            "is passed through an npm script",
            {
                "scripts/check.js": CLI,
                "package.json": '{\n  "scripts": {\n    "check": "node scripts/check.js"\n  }\n}\n',
                ".github/workflows/d.yml": workflow("npm run check -- --strict-audit"),
            },
            dropFlag,
            /d\.yml:L7 still uses --strict-audit/,
        ],
        [
            "belongs to a tool that reads the file",
            {
                "scripts/check.js": CLI,
                ".github/workflows/d.yml": workflow(
                    "node scripts/check.js && npx prettier scripts/check.js --strict-audit",
                ),
            },
            dropFlag,
        ],
        [
            "belongs to another compose service",
            {
                "server.js": SERVER,
                "docker-compose.yml": compose(
                    '    command: ["node", "server.js"]\n',
                    '  mock:\n    image: prism\n    command: ["mock", "--port", "4010"]\n',
                ),
            },
            dropPort,
        ],
        [
            "is in the args list of the right container",
            {
                "server.js": SERVER,
                "k8s/app.yaml":
                    'spec:\n  containers:\n    - name: other\n      command: ["mock"]\n      args: ["--port"]\n    - name: api\n      command: ["node", "server.js"]\n      args:\n        - --port=1\n',
            },
            dropPort,
            /app\.yaml:L9 still uses --port/,
        ],
        [
            "is in the CMD of an image",
            {
                "server.py": ARGPARSE,
                Dockerfile:
                    'FROM python:3.12\nCOPY server.py .\nENTRYPOINT ["python", "server.py"]\nCMD ["--name", "x"]\n',
            },
            dropName("server.py"),
            /Dockerfile:L4 still uses --name/,
        ],
        [
            "belongs to docker in a README",
            {
                "server.py": ARGPARSE,
                "README.md": "# API\n\n```sh\ndocker run --name api python:3.12 python /app/server.py\n```\n",
            },
            dropName("server.py"),
        ],
        [
            "belongs to a file of the same name",
            {
                "services/api/main.py": ARGPARSE,
                "services/worker/main.py": ARGPARSE,
                ".github/workflows/d.yml": `${workflow("python services/api/main.py")}      - run: python main.py --name w1\n        working-directory: services/worker\n`,
            },
            dropName("services/api/main.py"),
        ],
        [
            "is in a command run from the folder of the file",
            {
                "services/api/main.py": ARGPARSE,
                ".github/workflows/d.yml": workflow("python main.py --name w1").replace(
                    "- run",
                    "- working-directory: services/api\n        run",
                ),
            },
            dropName("services/api/main.py"),
            /d\.yml:L8 still uses --name/,
        ],
        [
            "is only named by a doc sentence",
            {
                "scripts/check.js": CLI,
                "README.md": "# Checker\n\nSince 2.0 `scripts/check.js` no longer accepts `--strict-audit`.\n",
            },
            dropFlag,
        ],
        [
            "is only named by a trailing comment",
            {
                "scripts/check.js": CLI,
                ".github/workflows/d.yml": workflow("node scripts/check.js # was --strict-audit"),
            },
            dropFlag,
        ],
        [
            "is in a continued shell command",
            { "scripts/check.js": CLI, Makefile: "check:\n\tCI=1 $(NODE) scripts/check.js \\\n\t  --strict-audit\n" },
            dropFlag,
            /Makefile:L3 still uses --strict-audit/,
        ],
        [
            "leaves a plain variable of its name",
            {
                "scripts/sync.js":
                    'const dryRun = process.argv.includes("--dry-run");\nif (!dryRun) console.log("x");\n',
                ".github/workflows/d.yml": workflow("node scripts/sync.js --dry-run"),
            },
            (repo) => repo.edit("scripts/sync.js", 'process.argv.includes("--dry-run")', "false"),
            /d\.yml:L7 still uses --dry-run/,
        ],
        [
            "still works through typer beside a new explicit flag",
            {
                "sync.py": 'import sys\ndry_run = "--dry-run" in sys.argv\nprint(dry_run)\n',
                ".github/workflows/d.yml": workflow("python sync.py --dry-run"),
            },
            (repo) =>
                repo.write(
                    "sync.py",
                    'import typer\ndef main(dry_run: bool = False, limit: int = typer.Option(10, "--limit")):\n    print(dry_run, limit)\ntyper.run(main)\n',
                ),
        ],
        [
            "still works through minimist",
            { "server.js": SERVER, ".github/workflows/d.yml": workflow("node server.js --port 1") },
            (repo) => repo.edit("server.js", 'process.argv.includes("--port")', "minimist(process.argv).port"),
        ],
        ...[
            "nodemon scripts/check.js --strict-audit",
            "pm2 start scripts/check.js -- --strict-audit",
            "timeout 60 ./scripts/check.js --strict-audit",
            "if ! ./scripts/check.js --strict-audit; then exit 1; fi",
            "OUT=$(node scripts/check.js --strict-audit)",
            "node scripts/check.js $(git ls-files) --strict-audit",
        ].map((command) => [
            `is passed by ${command}`,
            { "scripts/check.js": CLI, ".github/workflows/d.yml": workflow(command) },
            dropFlag,
            /d\.yml:L7 still uses --strict-audit/,
        ]),
        [
            "is passed by a silent Makefile recipe",
            { "server.py": ARGPARSE, Makefile: "run:\n\t@$(PYTHON) server.py --name x\n" },
            dropName("server.py"),
            /Makefile:L2 still uses --name/,
        ],
        [
            "belongs to a nested command",
            {
                "scripts/check.js": CLI,
                ".github/workflows/d.yml": workflow(
                    "node scripts/check.js $(git diff --strict-audit) `git log --strict-audit`",
                ),
            },
            dropFlag,
        ],
        [
            "belongs to npm itself",
            {
                "scripts/check.js": CLI,
                "package.json":
                    '{\n  "scripts": {\n    "check": "node scripts/check.js",\n    "ci": "npm run check --strict-audit"\n  }\n}\n',
            },
            dropFlag,
        ],
        [
            "belongs to another command of a container",
            {
                "scripts/check.js": CLI,
                "docker-compose.yml": compose(
                    '    command: ["sh", "-c", "node scripts/check.js && other --strict-audit"]\n',
                ),
            },
            dropFlag,
        ],
        [
            "is in one command of a container",
            {
                "scripts/check.js": CLI,
                "docker-compose.yml": compose(
                    '    command: ["sh", "-c", "node scripts/check.js --strict-audit && other"]\n',
                ),
            },
            dropFlag,
            /docker-compose\.yml:L4 still uses --strict-audit/,
        ],
    ]);
});

describe("a removed env var", () => {
    const DB = "export const url = process.env.DATABASE_URL;\n";
    const drop = (repo) => repo.edit("src/db.js", "process.env.DATABASE_URL", "load().url");
    cases([
        [
            "was renamed and the workflow lacks the new name",
            { "src/db.js": "console.log(process.env.API_TOKEN);\n", ".github/workflows/d.yml": step("API_TOKEN") },
            (repo) => repo.edit("src/db.js", "API_TOKEN", "SERVICE_TOKEN"),
            /d\.yml:L9 sets API_TOKEN, not SERVICE_TOKEN/,
        ],
        [
            "was renamed to an unrelated name",
            { "src/db.js": "console.log(process.env.SENTRY_DSN);\n", ".github/workflows/d.yml": step("SENTRY_DSN") },
            (repo) => repo.edit("src/db.js", "SENTRY_DSN", "ERROR_URL"),
            /d\.yml:L9 sets SENTRY_DSN, not ERROR_URL/,
        ],
        [
            "is dropped beside a new optional one",
            {
                "src/db.js":
                    'if (!process.env.DATABASE_URL) throw new Error("no url");\nexport const db = new PrismaClient();\n',
                ".github/workflows/d.yml": step("DATABASE_URL"),
            },
            (repo) =>
                repo.write(
                    "src/db.js",
                    'const log = process.env.DATABASE_LOG === "1";\nexport const db = new PrismaClient({ log });\n',
                ),
        ],
        [
            "belongs to the database image",
            {
                "src/db.js": "export const password = process.env.POSTGRES_PASSWORD;\n",
                "docker-compose.yml": compose(
                    "    command: node src/db.js\n",
                    "  db:\n    image: postgres:16\n    environment:\n      POSTGRES_PASSWORD: dev\n",
                ),
            },
            (repo) => repo.edit("src/db.js", "POSTGRES_PASSWORD", "DATABASE_URL"),
        ],
        [
            "is still read by a tool the script starts",
            {
                "scripts/release.js":
                    'import { execSync } from "node:child_process";\nif (!process.env.GH_TOKEN) throw new Error("no token");\nexecSync("gh release create v1");\n',
                ".github/workflows/d.yml": step("GH_TOKEN").replace("src/db.js", "scripts/release.js"),
            },
            (repo) => repo.edit("scripts/release.js", 'if (!process.env.GH_TOKEN) throw new Error("no token");\n', ""),
        ],
        [
            "is still read by a schema",
            {
                "src/db.js": DB,
                "prisma/schema.prisma": 'datasource db {\n  url = env("DATABASE_URL")\n}\n',
                ".github/workflows/d.yml": step("DATABASE_URL"),
            },
            drop,
        ],
        [
            "is still read by a settings class",
            {
                "app/config.py": 'import os\nTOKEN = os.environ["API_TOKEN"]\n',
                ".github/workflows/d.yml": step("API_TOKEN").replace("node src/db.js", "python app/config.py"),
            },
            (repo) =>
                repo.write(
                    "app/config.py",
                    "from pydantic_settings import BaseSettings\nclass Settings(BaseSettings):\n    api_token: str\n",
                ),
        ],
        [
            "is still read by another file in a folder without git",
            { "src/db.js": DB, "src/worker.js": DB, ".github/workflows/d.yml": step("DATABASE_URL") },
            drop,
        ],
    ]);
});

describe("a new requirement", () => {
    const required = (repo) =>
        repo.edit("load.py", '"--name")', '"--name")\np.add_argument("--config", required=True)');
    cases([
        [
            "of a function is not expected in a compose file",
            { "src/db.js": "export const pool = 1;\n", "docker-compose.yml": compose("    command: node src/db.js\n") },
            (repo) =>
                repo.edit(
                    "src/db.js",
                    "export const pool",
                    'export function find(username) {\n    if (!username) throw new Error("username is required");\n}\nexport const pool',
                ),
        ],
        [
            "is not expected of an image that never runs the file",
            {
                "load.py": ARGPARSE,
                Dockerfile: 'FROM python:3.12\nCOPY load.py /app/load.py\nCMD ["python", "-m", "http.server"]\n',
            },
            required,
        ],
        [
            "is reported for a workflow that runs the file",
            { "load.py": ARGPARSE, ".github/workflows/d.yml": workflow("python load.py --name x") },
            required,
            /d\.yml lacks --config/,
        ],
        [
            "is reported for an image that runs the file",
            { "load.py": ARGPARSE, Dockerfile: 'FROM python:3.12\nCOPY load.py .\nCMD ["python", "load.py"]\n' },
            required,
            /Dockerfile lacks --config/,
        ],
        ...Object.entries({
            "a compose list": [
                "docker-compose.yml",
                compose("    command:\n      - python\n      - load.py\n      - --config\n      - x\n"),
            ],
            "container args": [
                "k8s/job.yaml",
                'containers:\n  - name: load\n    command: ["python", "load.py"]\n    args: ["--config", "x"]\n',
            ],
            "an image CMD": [
                "Dockerfile",
                'FROM python:3.12\nCOPY load.py .\nENTRYPOINT ["python", "load.py"]\nCMD ["--config", "x"]\n',
            ],
            "a folded command": [
                ".github/workflows/d.yml",
                workflow(">\n          python load.py\n          --config x"),
            ],
            "a wrapped plain command": [".github/workflows/d.yml", workflow("python load.py\n          --config x")],
        }).flatMap(([name, [file, text]]) => [
            [`is already met by ${name}`, { "load.py": ARGPARSE, [file]: text }, required],
            [
                `is reported for ${name}`,
                { "load.py": ARGPARSE, [file]: text.replace("--config", "--name") },
                required,
                /lacks --config/,
            ],
        ]),
        [
            "may be met when the image is run",
            { "load.py": ARGPARSE, Dockerfile: 'FROM python:3.12\nCOPY load.py .\nENTRYPOINT ["python", "load.py"]\n' },
            required,
        ],
        [
            "is met by the npm script a workflow runs",
            {
                "load.py": ARGPARSE,
                "package.json": '{\n  "scripts": {\n    "load": "python load.py --config x"\n  }\n}\n',
                ".github/workflows/d.yml": workflow("npm run load"),
            },
            required,
        ],
        [
            "is not expected of a path filter",
            {
                "load.py": ARGPARSE,
                ".github/workflows/d.yml": `on:\n  push:\n    paths:\n      - load.py\n  pull_request:\n    paths: ["load.py"]\n${workflow("python load.py --config x")}`,
            },
            required,
        ],
        [
            "is not expected of a Makefile prerequisite",
            { "load.py": ARGPARSE, Makefile: "out.json: load.py\n\tpython load.py --config x\n" },
            required,
        ],
        [
            "of an argument over several lines is missing in a command",
            {
                "load.py": ARGPARSE.replace(
                    'p.add_argument("--name")',
                    'p.add_argument(\n    "-n",\n    "--name",\n    type=lambda text: text.strip(),\n)',
                ),
                ".github/workflows/d.yml": workflow("python load.py"),
            },
            (repo) => repo.edit("load.py", ".strip(),\n", ".strip(),\n    required=True,\n"),
            /lacks --name/,
        ],
        [
            "is not expected of a help call",
            { "load.py": ARGPARSE, ".github/workflows/d.yml": workflow("python load.py --help") },
            required,
        ],
        [
            "of one subcommand is not expected of another",
            {
                "load.py":
                    'import argparse\np = argparse.ArgumentParser()\nsub = p.add_subparsers()\nsub.add_parser("export")\nprint(p.parse_args())\n',
                ".github/workflows/d.yml": workflow("python load.py export"),
            },
            (repo) =>
                repo.edit(
                    "load.py",
                    "print(",
                    'sub.add_parser("import").add_argument("--file", required=True)\nprint(',
                ),
        ],
    ]);
});

describe("a removed export", () => {
    const PLUGIN = "export function setup() {\n    return 1;\n}\n";
    const rename = (repo) => repo.edit("src/plugin.js", "setup", "start");
    const lazyUses = {
        "a namespace":
            'export async function run() {\n    const plugin = await import("./plugin.js");\n    return plugin.setup();\n}\n',
        "an awaited import":
            'export async function run() {\n    const ready = true;\n    return (await import("./plugin.js")).setup(ready);\n}\n',
        "a destructured import":
            'export async function run() {\n    const path = "x";\n    const { setup } = await import("./plugin.js");\n    return setup(path);\n}\n',
        "a then callback":
            'export function run() {\n    return import("./plugin.js")\n        .then((m) => m.setup());\n}\n',
        "a list of imports":
            'export async function run() {\n    const [other, plugin] = await Promise.all([import("./other.js"), import("./plugin.js")]);\n    return plugin.setup(other);\n}\n',
        "a destructured list of imports":
            'export async function run() {\n    const\n        [{ setup }] = await Promise.all([import("./plugin.js")]);\n    return setup();\n}\n',
        "a cached import":
            'let plugin; export async function run() {\n    plugin ??= await import("./plugin.js");\n    return plugin.setup();\n}\n',
        "a loader function":
            'const load = () => import("./plugin.js");\nexport async function run() {\n    const { setup } = await load();\n    return setup();\n}\n',
        "a typed variable":
            'export async function run() {\n    const plugin: typeof import("./plugin.js") = await import("./plugin.js");\n    return plugin.setup();\n}\n',
    };
    cases([
        [
            "shares its name with an npm script suffix",
            {
                "scripts/build.js": "export function build() {}\nbuild();\n",
                "package.json":
                    '{\n  "scripts": {\n    "build": "node scripts/build.js",\n    "docs:build": "vitepress build",\n    "ci": "npm run docs:build"\n  }\n}\n',
            },
            (repo) => repo.edit("scripts/build.js", "build()", "bundle()", { all: true }),
        ],
        [
            "shares its name with a step output",
            {
                "scripts/release.js": "export function changelog() {}\nchangelog();\n",
                ".github/workflows/d.yml": workflow('node scripts/release.js "${{ steps.notes.outputs.changelog }}"'),
            },
            (repo) => repo.edit("scripts/release.js", "changelog()", "renderNotes()", { all: true }),
        ],
        [
            "is named by the module reference of a server command",
            {
                "app/main.py": "def application():\n    pass\n",
                Dockerfile: 'FROM python:3.12\nCOPY app/main.py app/\nCMD ["uvicorn", "app.main:application"]\n',
            },
            (repo) => repo.edit("app/main.py", "application", "service"),
            /Dockerfile:L3 still uses application/,
        ],
        [
            "shares its name with a key in a file that loads the module",
            {
                "pages/Home.jsx": HOME,
                "app.js":
                    'const Home = lazy(() => import("./pages/Home.jsx"));\nexport const routes = [\n    { path: "/", component: Home, title: "Start" },\n];\ndocument.title = "x";\n',
            },
            (repo) => repo.edit("pages/Home.jsx", 'export const title = "Home";\n', ""),
        ],
        ...Object.entries(lazyUses).map(([name, loader]) => [
            `is used through ${name}`,
            { "src/plugin.js": PLUGIN, "src/loader.js": loader },
            rename,
            /destructured|function/.test(name) ? /⚠ .*loader\.js:L[34]/ : /⚠ .*loader\.js:L3/,
        ]),
        ...Object.entries({
            import_module: 'import importlib\nmod = importlib.import_module("plugins.tax")\nmod.setup()\n',
            getattr:
                'from importlib import import_module\nmod = import_module("plugins.tax")\ngetattr(mod, "setup")()\n',
            "import_module of every plugin":
                'import importlib\nfor name in ["tax"]: mod = importlib.import_module(f"plugins.{name}")\nmod.setup()\n',
        }).map(([name, loader]) => [
            `is used through ${name}`,
            { "plugins/tax.py": "def setup():\n    pass\n", "loader.py": loader },
            (repo) => repo.edit("plugins/tax.py", "setup", "start"),
            /⚠ .*loader\.py:L3/,
        ]),
        [
            "is read by its key",
            {
                "src/plugin.js": PLUGIN,
                "src/loader.js":
                    'const load = () => import("./plugin.js");\nexport async function run() { const plugin = await load();\n    return plugin["setup"]();\n}\n',
            },
            rename,
            /⚠ .*loader\.js:L3/,
        ],
        [
            "shares its name with a member of the next module",
            {
                "src/plugin.js": PLUGIN,
                "src/other.js": PLUGIN,
                "src/loader.js":
                    'export async function run() {\n    let plugin = await import("./plugin.js");\n    console.log(plugin.name);\n    plugin = await import("./other.js");\n    return plugin.setup();\n}\n',
            },
            rename,
        ],
        [
            "shares its name with an export of a module loaded beside it",
            {
                "src/plugin.js": PLUGIN,
                "src/other.js": PLUGIN,
                "src/loader.js":
                    'export async function run() {\n    const [plugin, other] = await Promise.all([import("./plugin.js"), import("./other.js")]);\n    return other.setup(plugin);\n}\n',
            },
            rename,
        ],
        [
            "is used by a loader of every plugin",
            {
                "src/plugins/tax.js": PLUGIN,
                "src/loader.js":
                    'import { readdirSync } from "node:fs";\nexport async function run() {\n    for (const f of readdirSync(new URL("./plugins", import.meta.url))) {\n        const mod = await import(new URL(`./plugins/${f}`, import.meta.url).href);\n        mod.setup();\n    }\n}\n',
            },
            (repo) => repo.edit("src/plugins/tax.js", "setup", "start"),
            /⚠ .*loader\.js:L5/,
        ],
    ]);
});

describe("a route", () => {
    const base = {
        "src/handlers.js": "export function create(req, res) {}\n",
        "src/routes.js": HANDLED,
        "src/client.js": client("/api/orders"),
    };
    const both = {
        ...base,
        "src/routes.js": HANDLED.replace(OLD_ROUTE, `app.get("/api/orders", create);\n    ${OLD_ROUTE}`),
    };
    const rewrites = {
        "a wrapped call": 'app.post(\n        "/api/orders",\n        create,\n    );',
        "a generic call": 'app.post<Body>("/api/orders", create);',
        "a constant": 'const ORDERS = "/api/orders";\n    app.post(ORDERS, create);',
        "a template": 'const BASE = "/api";\n    app.post(`${BASE}/orders`, create);',
        "an interpolated segment": 'const NAME = "orders";\n    app.post(`/api/${NAME}`, create);',
        "a list of paths": 'app.post(["/api/orders", "/api/purchases"], create);',
        "an options object": 'app.route({ method: "POST", url: "/api/orders", handler: create });',
    };
    const split = (path) => ({
        "src/handlers.js": base["src/handlers.js"],
        "src/client.js": client("/api/orders"),
        "src/orders.js": routerFile(path),
        "src/app.js": `import { create } from "./handlers.js";\nexport function register(app) {\n    app.get("/api/orders", create);\n    ${OLD_ROUTE}\n}\n`,
    });
    const mounted = {
        "src/app.js": appFile("app.use(router);"),
        "src/orders.js": routerFile("/api/orders"),
        "src/client.js": client("/api/orders"),
    };
    const web =
        'import { apiClient } from "./http.js";\nexport const order = (body) => apiClient.post("/api/orders", body);\n';
    const toPurchases = (file) => (repo) => repo.edit(file, '"/api/orders"', '"/api/purchases"');
    cases([
        ...Object.entries(rewrites).flatMap(([name, code]) => [
            [`is rewritten as ${name}`, base, (repo) => repo.edit("src/routes.js", OLD_ROUTE, code)],
            [
                `beside another method is rewritten as ${name}`,
                both,
                (repo) => repo.edit("src/routes.js", OLD_ROUTE, code),
            ],
        ]),
        [
            "gets a numeric parameter",
            {
                ...base,
                "src/routes.js": HANDLED.replace("/api/orders", "/api/orders/:id"),
                "src/client.js": 'export const get = (id) => fetch(`/api/orders/${id}`, { method: "POST" });\n',
            },
            (repo) => repo.edit("src/routes.js", '/:id"', '/:id(\\\\d+)"'),
        ],
        [
            "moves to a router under a prefix",
            split("/orders"),
            (repo) =>
                repo.edit(
                    "src/app.js",
                    `${OLD_ROUTE}\n}`,
                    'app.use("/api", router);\n}\nimport { router } from "./orders.js";',
                ),
        ],
        [
            "loses one method in the same file",
            both,
            (repo) => repo.edit("src/routes.js", `    ${OLD_ROUTE}\n`, ""),
            /client\.js:L3 still uses POST \/api\/orders/,
        ],
        [
            "moves its prefix into a FastAPI router",
            { "app/orders.py": FASTAPI, "web/client.js": client("/api/orders") },
            (repo) =>
                repo.write(
                    "app/orders.py",
                    FASTAPI.replace("APIRouter()", 'APIRouter(prefix="/api")').replace('"/api/orders"', '"/orders"'),
                ),
        ],
        [
            "is renamed after an unrelated edit to a client",
            { ...base, "src/admin.js": client("/api/orders") },
            (repo) => {
                repo.edit("src/admin.js", "create(body)", "send(body)");
                return toPurchases("src/routes.js")(repo);
            },
            /client\.js:L3 still uses \/api\/orders/,
        ],
        [
            "is not defined by a client instance",
            {
                "web/http.js": 'import axios from "axios";\nexport const apiClient = axios.create({});\n',
                "web/orders.js": web,
                "jobs/import.js": client("/api/orders"),
            },
            toPurchases("web/orders.js"),
        ],
        [
            "shares its path with an imported module",
            {
                ...base,
                "src/api/orders.js": "export const toBody = (x) => x;\n",
                "src/client.js":
                    'import axios from "axios";\nimport { toBody } from "./api/orders";\nexport const create = (x) => axios.post("/api/purchases", toBody(x));\n',
                "src/other.js":
                    'import { toBody } from "@/api/orders";\nexport const post = (x) => fetch("/api/orders2", toBody(x));\n',
            },
            toPurchases("src/routes.js"),
        ],
        [
            "is called on another host",
            { ...base, "src/client.js": client("https://api.partner.com/api/orders") },
            (repo) => repo.edit("src/routes.js", "app.post(", "app.put("),
        ],
        [
            "is called on a local host",
            { "app/orders.py": FASTAPI, "scripts/seed.py": python("http://localhost:8000/api/orders") },
            toPurchases("app/orders.py"),
            /seed\.py:L3 still uses \/api\/orders/,
        ],
        ...["use", "all"].flatMap((verb) => {
            const files = {
                ...base,
                "src/routes.js": HANDLED.replace(OLD_ROUTE, `app.${verb}("/api/*", create);\n    ${OLD_ROUTE}`),
            };
            return [
                [
                    `is renamed beside app.${verb} of a wildcard`,
                    files,
                    toPurchases("src/routes.js"),
                    /client\.js:L3 still uses \/api\/orders/,
                ],
                [
                    `changes its method beside app.${verb} of a wildcard`,
                    files,
                    (repo) => repo.edit("src/routes.js", "app.post(", "app.put("),
                    /client\.js:L3 still uses POST \/api\/orders/,
                ],
            ];
        }),
        [
            "is replaced by a wildcard",
            base,
            (repo) => repo.edit("src/routes.js", OLD_ROUTE, 'app.all("/api/*", create);'),
        ],
        [
            "is renamed below a comment about it",
            { ...base, "src/routes.js": `// Mirrors '/api/orders' in the old service.\n${HANDLED}` },
            (repo) => repo.edit("src/routes.js", 'post("/api/orders"', 'post("/api/purchases"'),
            /client\.js:L3/,
        ],
    ]);

    test("gets its prefix from the app in a second edit", async (t) => {
        const repo = await makeRepo(t, mounted);
        assert.match(
            repo.edit("src/orders.js", '"/api/orders"', '"/orders"'),
            /client\.js:L3 still uses \/api\/orders/,
        );
        assert.doesNotMatch(repo.edit("src/app.js", "app.use(router)", 'app.use("/api", router)'), /⚠/);
        assert.equal(repo.stop(), "");
    });
});

describe("a flag declared without dashes", () => {
    const run = (command) => ({ ".github/workflows/d.yml": workflow(command) });
    const parse =
        'import { parseArgs } from "node:util";\nconst { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, out: { type: "string" } } });\nconsole.log(values["dry-run"], values.out);\n';
    const yargs =
        'import yargs from "yargs";\nconst argv = yargs(process.argv.slice(2)).option("dry-run", { type: "boolean" }).argv;\nconsole.log(argv.dryRun);\n';
    const rename =
        (file, ...names) =>
        (repo) =>
            repo.write(
                file,
                names.reduce(
                    (text, [a, b]) => text.replaceAll(a, b),
                    { "x.js": parse, "y.js": yargs }[file.split("/").pop()],
                ),
            );
    const stale = /d\.yml:L7 still uses --dry-run/;
    cases([
        [
            "in parseArgs",
            { "bin/x.js": parse, ...run("node bin/x.js --dry-run") },
            rename("bin/x.js", ["dry-run", "preview"]),
            stale,
        ],
        [
            "in yargs",
            { "bin/y.js": yargs, ...run("node bin/y.js --dry-run") },
            rename("bin/y.js", ["dry-run", "preview"], ["dryRun", "preview"]),
            stale,
        ],
        ...Object.entries({
            "below a comment":
                'import { parseArgs } from "node:util";\nconst { values } = parseArgs({ options: {\n    // Only print the plan.\n    "dry-run": { type: "boolean" },\n} });\nconsole.log(values);\n',
            "beside another options object":
                'import { parseArgs } from "node:util";\nconst options = { cwd: process.cwd() };\nconst { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });\nconsole.log(options, values);\n',
            "in a named object":
                'import { parseArgs } from "node:util";\nconst FLAGS = { "dry-run": { type: "boolean" } };\nconst { values } = parseArgs({ options: FLAGS });\nconsole.log(values);\n',
            "in yargs options":
                'import yargs from "yargs";\nconsole.log(yargs(process.argv.slice(2)).options({ "dry-run": { type: "boolean" } }).strict().argv);\n',
            "as a yargs boolean":
                'import yargs from "yargs";\nconsole.log(yargs(process.argv.slice(2)).boolean("dry-run").strict().argv);\n',
        }).map(([name, code]) => [
            name,
            { "bin/x.js": code, ...run("node bin/x.js --dry-run") },
            (repo) => repo.edit("bin/x.js", '"dry-run"', '"preview"'),
            stale,
        ]),
        ...Object.entries({
            "moves behind another file": [
                {
                    "src/cli/index.js": 'export { options } from "./options.js";\n',
                    "src/cli/options.js": 'export const options = { "dry-run": { type: "boolean" } };\n',
                },
                'import { parseArgs } from "node:util";\nimport { options } from "../src/cli/index.js";\nconst { values } = parseArgs({ options: options });\nconsole.log(values);\n',
            ],
            "moves to a JSON file": [
                { "bin/flags.json": '{ "dry-run": { "type": "boolean" } }\n' },
                'import { parseArgs } from "node:util";\nimport { readFileSync } from "node:fs";\nconst { values } = parseArgs({ options: JSON.parse(readFileSync(new URL("./flags.json", import.meta.url), "utf8")) });\nconsole.log(values);\n',
            ],
            "is forwarded to another program": [
                {},
                'import { spawnSync } from "node:child_process";\nspawnSync("node", ["lib/cli.js", ...process.argv.slice(2)], { stdio: "inherit" });\n',
            ],
            "is spelled in one word": [
                {},
                'import yargs from "yargs";\nconsole.log(yargs(process.argv.slice(2)).option("dryRun", { type: "boolean" }).argv);\n',
            ],
        }).map(([name, [more, code]]) => [
            `that ${name}`,
            { "bin/x.js": parse, ...more, ...run("node bin/x.js --dry-run") },
            (repo) => repo.write("bin/x.js", code),
        ]),
        [
            "that a script handles itself",
            {
                "scripts/deploy.sh":
                    'for arg in "$@"; do\n  case "$arg" in\n    --dry-run) DRY_RUN=1 ;;\n    *) exit 1 ;;\n  esac\ndone\n',
                ...run("./scripts/deploy.sh --dry-run"),
            },
            (repo) => repo.edit("scripts/deploy.sh", "--dry-run)", "--preview)"),
            stale,
        ],
        [
            "that a program hands to its own main",
            {
                "bin/x.js":
                    'function main(...args) {\n    if (args.includes("--dry-run")) console.log(1);\n}\nmain(...process.argv.slice(2));\n',
                ...run("node bin/x.js --dry-run"),
            },
            (repo) => repo.edit("bin/x.js", "--dry-run", "--preview"),
            stale,
        ],
        [
            "that a wrapper script hands on",
            {
                "scripts/deploy.sh": 'if [ "$1" = "--dry-run" ]; then echo dry; fi\n',
                ...run("./scripts/deploy.sh --dry-run"),
            },
            (repo) => repo.write("scripts/deploy.sh", 'exec node bin/x.js "$@"\n'),
        ],
        [
            "that the opposite of a boolean still covers",
            {
                "c.py": 'import argparse\np = argparse.ArgumentParser()\np.add_argument("--no-cache", action="store_true")\n',
                ...run("python c.py --no-cache"),
            },
            (repo) =>
                repo.edit(
                    "c.py",
                    '"--no-cache", action="store_true"',
                    '"--cache", action=argparse.BooleanOptionalAction, default=True',
                ),
        ],
        [
            "that becomes a shorthand",
            { "bin/x.js": parse.replaceAll("dry-run", "force"), ...run("node bin/x.js --force") },
            (repo) =>
                repo.write(
                    "bin/x.js",
                    'import { parseArgs } from "node:util";\nconst force = { type: "boolean" };\nconst { values } = parseArgs({ options: { force } });\nconsole.log(values);\n',
                ),
        ],
        [
            "that another program is given",
            { "bin/x.js": parse, ...run("node bin/x.js && npm publish --dry-run") },
            rename("bin/x.js", ["dry-run", "preview"]),
        ],
        [
            "that is still read",
            { "bin/y.js": yargs, ...run("node bin/y.js --dry-run") },
            rename("bin/y.js", ['.option("dry-run", { type: "boolean" })', ""]),
        ],
        [
            "whose name is also a plain key",
            {
                "bin/z.js": 'const options = { "dry-run": 1 };\nconsole.log(options, process.argv.slice(2));\n',
                ...run("node bin/z.js --dry-run"),
            },
            (repo) => repo.edit("bin/z.js", '"dry-run": 1', '"wet-run": 1'),
        ],
    ]);
});

describe("an env var that several edits rename", () => {
    const files = {
        "src/db.js": "const url = process.env.DATABASE_URL;\nconsole.log(url);\n",
        ".github/workflows/d.yml": step("DATABASE_URL"),
    };
    const line = (name) => `const url = process.env.${name};\n`;
    const old = "process.env.DATABASE_URL",
        both = "process.env.PG_URL ?? process.env.DATABASE_URL";
    const stale = /d\.yml:L9 sets DATABASE_URL, not PG_URL/;
    const edits =
        (...list) =>
        (repo) =>
            list.map(([a, b]) => repo.edit("src/db.js", a, b)).join("\n");
    cases([
        [
            "by adding first",
            files,
            edits([line("DATABASE_URL"), line("DATABASE_URL") + line("PG_URL")], [line("DATABASE_URL"), ""]),
            stale,
        ],
        [
            "by deleting first",
            files,
            edits([line("DATABASE_URL"), ""], ["console.log(url);", `${line("PG_URL")}console.log(url);`]),
            stale,
        ],
        ["through a fallback", files, edits([old, both], [both, "process.env.PG_URL"]), stale],
        ["but still falls back", files, edits([old, both], ["console.log(url)", "console.log(url, 1)"])],
        [
            "and rename back",
            files,
            edits([old, "process.env.PG_URL"], ["process.env.PG_URL", "load().url"], ["load().url", old]),
            /sets/,
        ],
        [
            "beside an unrelated one",
            files,
            edits(
                [line("DATABASE_URL"), "const url = load();\n"],
                ["console.log(url);", "console.log(url, process.env.LOG_LEVEL);"],
            ),
        ],
    ]);
    const jobs =
        'import os\n\n\ndef notify_slack(msg):\n    token = os.environ.get("SLACK_TOKEN")\n    if token:\n        send("slack", token, msg)\n\n\ndef main():\n    pass\n';
    const teams = jobs
        .slice(jobs.indexOf("def notify"), jobs.indexOf("def main"))
        .replaceAll("slack", "teams")
        .replace("SLACK", "TEAMS");
    const list = (...names) =>
        `const names = [\n${names.map((name) => `    process.env.${name},\n`).join("")}];\nconsole.log(names);\n`;
    const many = Array.from({ length: 70 }, (_, i) => `FEATURE_${i}_KEY`);
    const child = (name) =>
        `import { spawnSync } from "node:child_process";\nspawnSync("npm", ["test"], {\n    env: { ${name}: "x" },\n});\n`;
    cases([
        [
            "but in another function",
            {
                "app/jobs.py": jobs,
                ".github/workflows/d.yml": step("SLACK_TOKEN").replace("node src/db.js", "python app/jobs.py"),
            },
            (repo) =>
                repo.edit("app/jobs.py", "def main", `${teams}def main`) +
                repo.edit("app/jobs.py", jobs.slice(jobs.indexOf("def notify"), jobs.indexOf("def main")), ""),
        ],
        [
            "from a long list that only loses one",
            { "src/db.js": list("FIRST_KEY", ...many), ".github/workflows/d.yml": step("FIRST_KEY") },
            edits(["    process.env.FIRST_KEY,\n", ""]),
        ],
        [
            "of a child process",
            { "src/db.js": child("DATABASE_URL"), ".github/workflows/d.yml": step("DATABASE_URL") },
            edits(["DATABASE_URL", "TEST_DATABASE_URL"]),
        ],
        [
            "that is a plain variable",
            {
                "src/db.js": 'const env = "STAGE_ONE";\nconsole.log(env);\n',
                ".github/workflows/d.yml": step("STAGE_ONE"),
            },
            edits(["STAGE_ONE", "STAGE_TWO"]),
        ],
        [
            "that is also a Dockerfile word",
            {
                "src/db.js": "console.log(process.env.USER);\n",
                Dockerfile: "FROM node:22\nCOPY . .\nUSER node\nCMD node src/db.js\n",
            },
            edits(["env.USER", "env.DEPLOY_USER"]),
        ],
    ]);
    const compose =
        "services:\n  api:\n    command: node src/server.js\n    environment: &env\n      DATABASE_URL: x\n  worker:\n    command: node src/db.js\n    environment:\n      <<: *env\n";
    const two = (first, second) => `const url = process.env.${first} ?? process.env.${second};\nconsole.log(url);\n`;
    cases([
        [
            "in a container",
            {
                ...files,
                ".github/workflows/d.yml": "",
                "k8s/app.yaml":
                    'spec:\n  containers:\n    - name: app\n      command: ["node", "src/db.js"]\n      env:\n        - name: DATABASE_URL\n          value: postgres://db\n',
            },
            edits([old, "process.env.PG_URL"]),
            /app\.yaml:L6 sets DATABASE_URL/,
        ],
        [
            "in a shared YAML block",
            { ...files, "docker-compose.yml": compose },
            edits([old, "process.env.PG_URL"]),
            /compose\.yml:L5 sets DATABASE_URL/,
        ],
        [
            "of another service",
            {
                ...files,
                ".github/workflows/d.yml": "",
                "docker-compose.yml": compose.replace(" &env", "").replace("    environment:\n      <<: *env\n", ""),
            },
            edits([old, "process.env.PG_URL"]),
        ],
        [
            "for later steps",
            {
                ...files,
                ".github/workflows/d.yml":
                    'jobs:\n  d:\n    steps:\n      - run: |\n          echo "DATABASE_URL=x" >> "$GITHUB_ENV"\n      - run: node src/db.js\n',
            },
            edits([old, "process.env.PG_URL"]),
            /d\.yml:L5 sets DATABASE_URL/,
        ],
        [
            "as a Makefile default",
            { ...files, Makefile: "export\nDATABASE_URL ?= postgres://localhost\nrun:\n\tnode src/db.js\n" },
            edits([old, "process.env.PG_URL"]),
            /Makefile:L2 sets DATABASE_URL/,
        ],
        [
            "with a fallback that stays",
            {
                "src/db.js": two("MAIN_URL", "DATABASE_URL"),
                ".github/workflows/d.yml": `${step("MAIN_URL")}          DATABASE_URL: y\n`,
            },
            edits(["env.MAIN_URL", "env.PG_URL"]),
        ],
    ]);
    test("two in one list are told apart", async (t) => {
        const repo = await makeRepo(t, {
            "src/db.js": list("DATABASE_URL", "REDIS_URL"),
            ".github/workflows/d.yml": `${step("DATABASE_URL")}          REDIS_URL: y\n`,
        });
        repo.edit("src/db.js", "DATABASE_URL", "PG_URL");
        const note = repo.edit("src/db.js", "REDIS_URL", "CACHE_URL");
        assert.match(note, /sets REDIS_URL, not CACHE_URL/);
        assert.doesNotMatch(note + repo.stop(), /DATABASE_URL, not CACHE_URL|REDIS_URL, not PG_URL/);
    });
    test("is found when every hook runs in its own process", async (t) => {
        const repo = await makeRepo(t, files);
        delete repo.opts.sessionStore;
        repo.edit("src/db.js", old, both);
        assert.match(repo.edit("src/db.js", both, "process.env.PG_URL"), stale);
    });
    test("in different prompts is not one rename", async (t) => {
        const repo = await makeRepo(t, files);
        repo.edit("src/db.js", line("DATABASE_URL"), "");
        await repo.prompt("Log more.");
        assert.doesNotMatch(repo.edit("src/db.js", "console.log(url);", `${line("PG_URL")}console.log(url);`), /⚠/);
    });
});
