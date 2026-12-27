import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { makeRepo } from "../helpers/hook-repo.js";

const COST = "export function cost(base) {\n    return base * 2;\n}\n";
const PRICE = `${COST}export const RATE = 1.2;\n`;
const BUYER = 'import { cost } from "./price.js";\nconsole.log(cost(2));\n';
const GO_PRICE = "package price\n\nfunc Cost(b int) int {\n\treturn b * 2\n}\n\nfunc Tax(b int) int { return b }\n";
const GO_COST = "package price\n\nfunc Cost(b int) int {\n\treturn b * 2\n}\n";
const GO_MAIN = 'package main\n\nimport "ex/price"\n\nfunc main() {\n\tprintln(price.Cost(2))\n}\n';
const APP = "const app = express();\nfunction cost(base) {\n    return base;\n}\nmodule.exports = app;\n";
const PY_COST = "def cost(base):\n    return base * 2\n";
const PY_PRICE = `${PY_COST}\ndef tax(base):\n    return base\n`;
const PY_BUYER = "from price import cost\n\nprint(cost(2))\n";

/** Each case is [name, files, edit, the line it must print]. Without a line the edit must stay quiet, and so must the end of the turn. */
function check(cases) {
    for (const [name, files, edit, expected] of cases) {
        test(name, async (t) => {
            const repo = await makeRepo(t, files);
            const note = edit(repo);
            if (expected) return assert.match(note, expected);
            assert.doesNotMatch(note, /⚠/);
            assert.equal(repo.stop(), "");
        });
    }
}
const write = (file, text) => (repo) => repo.write(file, text);
const edit = (file, before, after) => (repo) => repo.edit(file, before, after);
const addRate = (file = "price.js") =>
    edit(file, "cost(base) {\n    return base", "cost(base, rate) {\n    return rate * base");

describe("a call through the whole module", () => {
    const lib = "function cost(base) {\n    return base;\n}\nfunction tax(base) {\n    return base;\n}\n";
    const cjs = `${lib}module.exports = { cost, tax };\n`,
        esm = `${lib}export default { cost, tax };\n`;
    const viaRequire =
        'const price = require("./price");\n\nfunction main() {\n    return price.cost(2);\n}\nmain();\n';
    const viaDefault = 'import price from "./price.js";\nconsole.log(price.cost(2));\n';
    const removed = (line) => new RegExp(`contract break: cost is gone -> (?:\\S+ )*buyer\\.js:L${line}`);
    const arity = (line) => new RegExp(`contract break: cost needs \`\\w+\` -> (?:\\S+ )*buyer\\.js:L${line}`);
    check([
        [
            "require, removed",
            { "price.js": cjs, "buyer.js": viaRequire },
            edit("price.js", "{ cost, tax }", "{ tax }"),
            removed(4),
        ],
        [
            "require, renamed with exports.name",
            { "price.js": "exports.cost = function (base) {\n    return base;\n};\n", "buyer.js": viaRequire },
            edit("price.js", "exports.cost", "exports.total"),
            removed(4),
        ],
        ["require, new parameter", { "price.js": cjs, "buyer.js": viaRequire }, addRate(), arity(4)],
        [
            "require, then destructured",
            { "price.js": cjs, "buyer.js": 'const price = require("./price");\nconst { cost: c } = price;\nc(2);\n' },
            addRate(),
            arity(3),
        ],
        [
            "default object, removed",
            { "price.js": esm, "buyer.js": viaDefault },
            edit("price.js", "{ cost, tax }", "{ tax }"),
            removed(2),
        ],
        ["default object, new parameter", { "price.js": esm, "buyer.js": viaDefault }, addRate(), arity(2)],
        [
            "a call split over two lines",
            {
                "price.js": PRICE,
                "buyer.js": 'import * as price from "./price.js";\nexport const run = (x) => price\n    .cost(x);\n',
            },
            edit("price.js", "function cost", "function total"),
            removed(3),
        ],
        [
            "require of one exported function",
            {
                "price.js": "module.exports = function cost(base) {\n    return base;\n};\n",
                "buyer.js": 'const cost = require("./price");\ncost(2);\n',
            },
            addRate(),
            /needs `\w+` -> (?:\S+ )*buyer\.js:L2/,
        ],
        [
            "a named import of the same file is another object",
            {
                "price.js": `${COST}export default createApi();\n`,
                "buyer.js": 'import price, { cost } from "./price.js";\nprice.cost(2);\ncost(2, 3);\n',
            },
            addRate(),
        ],
        [
            "a default object that is now built elsewhere",
            { "price.js": esm, "buyer.js": viaDefault },
            edit("price.js", "export default { cost, tax };", "const price = { cost, tax };\nexport default price;"),
        ],
    ]);

    test("the end of the turn asks about it too", async (t) => {
        const repo = await makeRepo(t, { "price.js": cjs, "buyer.js": viaRequire });
        addRate()(repo);
        assert.match(repo.stop(), /buyer\.js:L4/);
    });
});

describe("a Go name belongs to its package", () => {
    const files = { "go.mod": "module ex\n", "price/price.go": GO_PRICE, "main.go": GO_MAIN };
    const LINE =
        "package price\n\ntype Line struct {\n\tCost int\n}\n\nfunc Buy() Line {\n\treturn Line{Cost: Tax(2)}\n}\n\nfunc (l Line) Cost() int { return 1 }\n";
    const remove = write("price/price.go", "package price\n\nfunc Tax(b int) int { return b }\n");
    const moveTo = (file, text) => (repo) => {
        repo.write(file, text);
        return remove(repo);
    };
    check([
        ["moved to another file of the package", files, moveTo("price/cost.go", GO_COST)],
        [
            "moved into a group of another file",
            files,
            moveTo("price/cost.go", "package price\n\nvar (\n\tCost = func(b int) int { return b * 2 }\n)\n"),
        ],
        [
            "a field of the same name is not the function",
            files,
            moveTo("price/order.go", "package price\n\ntype Order struct {\n\tCost int\n}\n"),
            /Cost is gone -> (?:\S+ )*main\.go:L6/,
        ],
        [
            "only a test declares it",
            files,
            moveTo("price/cost_test.go", GO_COST),
            /Cost is gone -> (?:\S+ )*main\.go:L6/,
        ],
        ["removed from the package", files, remove, /Cost is gone -> (?:\S+ )*main\.go:L6/],
        [
            "a field, a key and a method of the same name are not the function",
            { ...files, "main.go": "package main\n", "price/line.go": LINE.replace("Tax(2)", "Cost(2)") },
            (repo) => {
                repo.edit("price/line.go", "Cost(2)", "Tax(2)");
                return remove(repo);
            },
        ],
        [
            "used beside a key of the same name",
            { ...files, "main.go": "package main\n", "price/line.go": LINE.replace("Tax(2)", "Cost(2)") },
            remove,
            /Cost is gone -> (?:\S+ )*price\/line\.go:L8/,
        ],
        [
            "removed from the root package",
            {
                "go.mod": "module example.com/price\n",
                "price.go": GO_PRICE,
                "cmd/main.go": GO_MAIN.replace("ex/price", "example.com/price"),
            },
            write("price.go", "package price\n\nfunc Tax(b int) int { return b }\n"),
            /Cost is gone -> (?:\S+ )*cmd\/main\.go:L6/,
        ],
    ]);
});

describe("an export written another way is still there", () => {
    const js = (text, buyer = BUYER) => [{ "price.js": PRICE, "buyer.js": buyer }, write("price.js", text)];
    const cjsBuyer = 'const { cost } = require("./price");\nconsole.log(cost(2));\n';
    const py = (text) => [{ "price.py": PY_PRICE, "buyer.py": PY_BUYER }, write("price.py", text)];
    const luau = (text) => [
        {
            "src/Price.luau": "local Price = {}\nfunction Price.cost(b)\n\treturn b * 2\nend\nreturn Price\n",
            "src/Buyer.luau": "local Price = require(script.Parent.Price)\nprint(Price.cost(2))\n",
        },
        write("src/Price.luau", text),
    ];
    const rust = (text) => [
        {
            "src/main.rs":
                'mod price;\nmod rates;\nuse crate::price::cost;\n\nfn main() {\n    println!("{}", cost(2));\n}\n',
            "src/price.rs": "pub fn cost(b: i32) -> i32 {\n    b * 2\n}\n",
            "src/rates.rs": "pub fn cost(b: i32) -> i32 {\n    b * 2\n}\n",
        },
        write("src/price.rs", text),
    ];
    check([
        [
            "export star",
            { "price.js": PRICE, "buyer.js": BUYER, "cost.js": COST },
            write("price.js", 'export * from "./cost.js";\n'),
        ],
        ["export star of a file that is not written yet", ...js('export * from "./cost.js";\n')],
        ["destructured export", ...js("export const {\n    cost,\n    tax: RATE,\n} = slice.actions;\n")],
        ["a second name in one declaration", ...js("export const RATE = 1.2, cost = memoize(base);\n")],
        ["a wrapped value in module.exports", ...js("module.exports = { cost: memoize(cost) };\n", cjsBuyer)],
        [
            "a method in module.exports",
            ...js("module.exports = {\n    cost(base) {\n        return base;\n    },\n};\n", cjsBuyer),
        ],
        ["spread into module.exports", ...js('module.exports = { ...require("./rates") };\n', cjsBuyer)],
        [
            "added to an exported value that is built elsewhere",
            { "price.js": `${APP}module.exports.cost = cost;\n`, "buyer.js": cjsBuyer },
            edit("price.js", "module.exports.cost", "app.cost"),
        ],
        ["assigned with Object.assign", ...js('Object.assign(exports, require("./rates"));\n', cjsBuyer)],
        [
            "a constant behind exports.name",
            {
                "price.js": "exports.RATE = 1.2;\n",
                "buyer.js": 'const { RATE } = require("./price");\nconsole.log(RATE);\n',
            },
            edit("price.js", "exports.RATE = 1.2;", "const RATE = Number(process.env.RATE);\nexports.RATE = RATE;"),
        ],
        ["Python import", ...py("from rates import (\n    cost,\n)\n")],
        ["Python assignment", ...py("cost = partial(_cost, 2)\n")],
        [
            "Python try and except",
            ...py(
                "try:\n    from fast import cost\nexcept ImportError:\n    def cost(base):\n        return base * 2\n",
            ),
        ],
        [
            "Go group",
            {
                "go.mod": "module ex\n",
                "price/price.go": "package price\n\nconst MinRate = 1\nconst MaxRate = 9\n",
                "main.go": 'package main\n\nimport "ex/price"\n\nfunc main() {\n\tprintln(price.MinRate)\n}\n',
            },
            write("price/price.go", "package price\n\nconst (\n\tMinRate = 1\n\tMaxRate = 9\n)\n"),
        ],
        ["Rust pub use", ...rust("pub use crate::rates::{self, cost};\n")],
        [
            "Luau frozen table",
            ...luau("local Price = {}\nfunction Price.cost(b)\n\treturn b * 2\nend\nreturn table.freeze(Price)\n"),
        ],
        [
            "Luau assigned function",
            ...luau("local Price = {}\nPrice.cost = function(b)\n\treturn b * 2\nend\nreturn Price\n"),
        ],
    ]);

    const isGone = /cost is gone/,
        isPrivate = /cost is private now/;
    check([
        [
            "removed beside an exported value that is built elsewhere",
            { "price.js": `${APP}module.exports.cost = cost;\n`, "buyer.js": cjsBuyer },
            edit("price.js", "module.exports.cost = cost;\n", ""),
            isPrivate,
        ],
        [
            "export star of a file without it",
            { "price.js": PRICE, "buyer.js": BUYER, "tax.js": "export const tax = 1;\n" },
            write("price.js", 'export * from "./tax.js";\n'),
            isGone,
        ],
        [
            "a private function left behind is not an export",
            ...js(PRICE.replace("export function", "function")),
            isPrivate,
        ],
        [
            "the old name as a value is not an export",
            ...js("function cost(base) {\n    return base;\n}\nexport { cost as total };\n"),
            isGone,
        ],
        [
            "the old name as a value in module.exports is not an export",
            ...js("module.exports = { total: cost };\n", cjsBuyer),
            isGone,
        ],
        [
            "a Python name inside a function is not an export",
            ...py("def tax(base):\n    cost = base\n    return cost\n"),
            isGone,
        ],
        [
            "a private Rust function is not an export",
            ...rust("pub struct Rate {\n    b: i32,\n}\nfn cost(b: i32) -> i32 {\n    b * 2\n}\n"),
            isPrivate,
        ],
        [
            "a private Luau function is not an export",
            ...luau(
                "local Price = {}\nlocal function cost(b)\n\treturn b * 2\nend\nPrice.total = cost\nreturn Price\n",
            ),
            isPrivate,
        ],
    ]);
});

describe("a class method", () => {
    const files = {
        "base.js": "export class Base {}\n",
        "store.js": "export class Store {\n    load(id) {\n        return id;\n    }\n}\n",
        "app.js":
            'import { Store } from "./store.js";\nconst store = new Store();\nexport function main() {\n    return store.load("a");\n}\n',
    };
    const toParent = write("store.js", 'import { Base } from "./base.js";\nexport class Store extends Base {}\n');
    check([
        [
            "rewritten as an arrow field",
            files,
            write("store.js", "export class Store {\n    load = async (id) => id;\n}\n"),
        ],
        [
            "moved to the parent class",
            { ...files, "base.js": "export class Base {\n    load(id) {\n        return id;\n    }\n}\n" },
            toParent,
        ],
        ["gone, and not in the parent class", files, toParent, /Store\.load is gone -> (?:\S+ )*app\.js:L4/],
        [
            "its class is exported on another line",
            files,
            write("store.js", "class Store {\n    load(id) {\n        return id;\n    }\n}\nexport { Store };\n"),
        ],
        ["renamed", files, edit("store.js", "load(id)", "fetch(id)"), /Store\.load is gone -> (?:\S+ )*app\.js:L4/],
    ]);
});

describe("a caller that no longer uses the export", () => {
    const first = (file, text, then) => (repo) => {
        repo.write(file, text);
        return then(repo);
    };
    const removeCost = write("price.js", "export const RATE = 1.2;\n");
    const files = { "price.js": PRICE, "buyer.js": BUYER, "cost.js": COST };
    const moved = 'import { cost } from "./cost.js";\nconsole.log(cost(2));\n';
    const python = {
        "app/__init__.py": "",
        "app/price.py": PY_PRICE,
        "app/costs.py": PY_COST,
        "app/buyer.py": PY_BUYER.replace("price", "app.price"),
    };
    check([
        ["imports it from the new module", files, first("buyer.js", moved, removeCost)],
        [
            "imports it from the new module beside the old one",
            files,
            first("buyer.js", `import { RATE } from "./price.js"; ${moved}`, removeCost),
        ],
        ["imports it from the new module when a parameter is added", files, first("buyer.js", moved, addRate())],
        [
            "imports the new name under the old one",
            files,
            first(
                "buyer.js",
                BUYER.replace("{ cost }", "{ total as cost }"),
                edit("price.js", "function cost", "function total"),
            ),
        ],
        [
            "has a variable of that name",
            files,
            first(
                "buyer.js",
                'import { total } from "./price.js";\nconst cost = total(2);\n',
                edit("price.js", "function cost", "function total"),
            ),
        ],
        [
            "imports it from the new Python module",
            python,
            first("app/buyer.py", PY_BUYER.replace("price", "app.costs"), edit("app/price.py", PY_COST, "")),
        ],
        [
            "still imports it from the old module",
            files,
            first("buyer.js", `// Buys.\n${BUYER}`, removeCost),
            /cost is gone -> (?:\S+ )*buyer\.js:L3/,
        ],
    ]);
});

describe("every way to import a file is still followed", () => {
    const rename = (file) => edit(file, "cost(base)", "total(base)");
    const through = (spec) => `import { cost } from "${spec}";\nexport const buy = () => cost(2);\n`;
    const alias = (from, to, spec) => ({
        "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { [from]: [to] } } }),
        "src/price.ts": COST,
        "src/buyer.ts": through(spec),
    });
    const isGone = (file, line) => new RegExp(`cost is gone -> (?:\\S+ )*${file}:L${line}`);
    check([
        [
            "two barrels",
            {
                "price.js": PRICE,
                "lib/index.js": 'export * from "../price.js";\n',
                "index.js": 'export { cost } from "./lib/index.js";\n',
                "buyer.js": through("./index.js"),
            },
            addRate(),
            /needs `\w+` -> (?:\S+ )*buyer\.js:L2/,
        ],
        [
            "a barrel that imports and then exports",
            {
                "price.js": PRICE,
                "index.js": 'import { cost } from "./price.js";\nexport { cost };\n',
                "buyer.js": through("./index.js"),
            },
            addRate(),
            /-> (?:\S+ )*buyer\.js:L2/,
        ],
        [
            "a path alias",
            {
                "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
                "src/price.ts": COST,
                "src/buyer.ts": through("@/price"),
            },
            rename("src/price.ts"),
            isGone("src/buyer\\.ts", 2),
        ],
        [
            "a named path alias",
            alias("@utils/*", "src/*", "@utils/price"),
            rename("src/price.ts"),
            isGone("src/buyer\\.ts", 2),
        ],
        [
            "a named path alias, new parameter",
            alias("@utils/*", "src/*", "@utils/price"),
            addRate("src/price.ts"),
            /needs `\w+` -> (?:\S+ )*src\/buyer\.ts:L2/,
        ],
        [
            "an alias for one file",
            alias("@costs", "src/price.ts", "@costs"),
            rename("src/price.ts"),
            isGone("src/buyer\\.ts", 2),
        ],
        [
            "an alias for a barrel",
            { ...alias("@utils/*", "src/*", "@utils/index"), "src/index.ts": 'export * from "./price";\n' },
            rename("src/price.ts"),
            isGone("src/buyer\\.ts", 2),
        ],
        [
            "an alias for another file",
            { ...alias("@utils/*", "lib/*", "@utils/price"), "lib/price.ts": COST },
            rename("src/price.ts"),
        ],
        [
            "a package import",
            {
                "package.json": '{"imports":{"#price":"./src/price.js"}}',
                "src/price.js": COST,
                "app/buyer.js": through("#price"),
            },
            rename("src/price.js"),
            isGone("app/buyer\\.js", 2),
        ],
        [
            "a file of a workspace package",
            {
                "package.json": '{"workspaces":["packages/*"]}',
                "packages/core/package.json": '{"name":"@acme/core"}',
                "packages/core/src/price.js": COST,
                "app/buyer.js": through("@acme/core/price"),
            },
            rename("packages/core/src/price.js"),
            isGone("app/buyer\\.js", 2),
        ],
        [
            "a query",
            { "price.js": COST, "buyer.js": through("./price.js?v=1") },
            rename("price.js"),
            isGone("buyer\\.js", 2),
        ],
        [
            "a workspace package",
            {
                "package.json": '{"workspaces":["packages/*"]}',
                "packages/core/package.json": '{"name":"pricing","main":"src/index.js"}',
                "packages/core/src/index.js": COST,
                "app/buyer.js": through("pricing"),
            },
            rename("packages/core/src/index.js"),
            isGone("app/buyer\\.js", 2),
        ],
        [
            "a Python module",
            { "price.py": PY_PRICE, "buyer.py": "import price\n\nprint(price.cost(2))\n" },
            rename("price.py"),
            isGone("buyer\\.py", 3),
        ],
        [
            "a Python star import",
            { "price.py": PY_PRICE, "buyer.py": "from price import *\n\nprint(cost(2))\n" },
            rename("price.py"),
            isGone("buyer\\.py", 3),
        ],
        [
            "a Rust module path",
            {
                "src/lib.rs": "pub mod price;\npub mod buyer;\n",
                "src/price.rs": "pub fn cost(base: i32) -> i32 { base }\n",
                "src/buyer.rs": "use crate::price;\n\npub fn buy() -> i32 { price::cost(2) }\n",
            },
            edit("src/price.rs", "cost(base: i32)", "total(base: i32)"),
            isGone("src/buyer\\.rs", 3),
        ],
        [
            "a Rust name passed on by its parent module",
            {
                "src/lib.rs": "pub mod a;\npub mod buyer;\n",
                "src/a/mod.rs": "mod price;\npub use price::cost;\n",
                "src/a/price.rs": "pub fn cost(base: i32) -> i32 { base }\n",
                "src/buyer.rs": "use crate::a::cost;\n\npub fn buy() -> i32 { cost(2) }\n",
            },
            edit("src/a/price.rs", "cost(base: i32)", "cost(base: i32, rate: i32)"),
            /needs 2 arguments, not 1 -> (?:\S+ )*src\/buyer\.rs:L3/,
        ],
    ]);
});

describe("a call on another object in a file that loads the module", () => {
    const config = "const cache = new Map();\nexport function get(key) {\n    return cache.get(key);\n}\n";
    const loader = (call) =>
        `const headers = new Map();\nexport async function main() {\n    const config = await import("./config.js");\n    headers.get("x");\n    return ${call};\n}\n`;
    const addFallback = edit(
        "config.js",
        "get(key) {\n    return cache.get(key)",
        "get(key, fallback) {\n    return fallback(cache.get(key))",
    );
    check([
        ["is not a call to the export", { "config.js": config, "app.js": loader('config.get("A", "b")') }, addFallback],
        [
            "does not hide the real call",
            { "config.js": config, "app.js": loader('config.get("A")') },
            addFallback,
            /⚠.*app\.js:L5/,
        ],
        [
            "is not a call to the export when the value depends on it",
            {
                "config.js": config,
                "app.js":
                    'import * as config from "./config.js";\nconst cache = config ? new Map() : null;\ncache.get("x");\n',
            },
            addFallback,
        ],
    ]);
});

describe("a module value that is used on the spot", () => {
    const cjs =
        "function cost(base) {\n    return base;\n}\nfunction tax(base) {\n    return base;\n}\nmodule.exports = { cost, tax };\n";
    const factory =
        "function createLogger(name) {\n    return { info: () => name };\n}\nfunction info(message) {\n    return message;\n}\nmodule.exports = createLogger;\nmodule.exports.info = info;\n";
    const logger = (args) => ({
        "log.js": factory,
        "app.js": `const log = require("./log")(${args});\n\nlog("start");\nlog.info("start");\n`,
    });
    const needsTwo = (line) => new RegExp(`needs \`\\w+\` -> (?:\\S+ )*app\\.js:L${line}`);
    check([
        [
            "what a factory returns is not the module",
            logger('"app"'),
            edit("log.js", "info(message) {", "info(message, level) {\n    level.trim();"),
        ],
        [
            "what a factory returns is not the factory",
            logger('"app", {}'),
            edit("log.js", "(name) {", "(name, options) {\n    options.level.trim();"),
        ],
        [
            "the call to the factory",
            logger('"app"'),
            edit("log.js", "(name) {", "(name, options) {\n    options.level.trim();"),
            needsTwo(1),
        ],
        [
            "a member of require",
            { "price.js": cjs, "app.js": 'const { log } = console;\nlog(require("./price").cost(2));\n' },
            addRate(),
            needsTwo(2),
        ],
        [
            "a member of require, removed",
            { "price.js": cjs, "app.js": 'const { log } = console;\nlog(require("./price").cost(2));\n' },
            edit("price.js", "{ cost, tax }", "{ tax }"),
            /cost is gone -> (?:\S+ )*app\.js:L2/,
        ],
        [
            "a member of an awaited import",
            {
                "price.js": PRICE,
                "app.js": 'export async function run() {\n    return (await import("./price.js")).cost(2);\n}\n',
            },
            addRate(),
            /⚠.*app\.js:L2/,
        ],
        [
            "a member in a promise callback",
            {
                "price.js": PRICE,
                "app.js": 'export const run = () => import("./price.js")\n    .then((price) => price.cost(2));\n',
            },
            addRate(),
            /⚠.*app\.js:L2/,
        ],
        [
            "the same member of another module",
            {
                "price.js": PRICE,
                "other.js": COST,
                "app.js":
                    'export async function run() {\n    return (await import("./other.js")).cost((await import("./price.js")).RATE);\n}\n',
            },
            addRate(),
        ],
    ]);
});

describe("a new parameter that callers may leave out", () => {
    const files = { "price.js": "export function cost(base) {\n    return base * 2;\n}\n", "buyer.js": BUYER };
    const body = (...lines) =>
        write(
            "price.js",
            `const scale = (n, rate) => n * rate;\nconst log = (n, tag) => print(n, tag);\nexport function cost(base, extra) {\n${lines.map((line) => `    ${line}\n`).join("")}}\n`,
        );
    const breaks = /needs `\w+` -> (?:\S+ )*buyer\.js:L2/;
    check([
        ["is only handed on", files, body("return fetch(base, extra);")],
        ["is handed to a local function that does not need it", files, body("return log(base, extra);")],
        ["is only compared", files, body("return extra === 'go' ? base : base * 2;")],
        ["has a fallback", files, body("const rate = extra ?? 2;", "return base * rate;")],
        ["is checked before it is read", files, body("return extra ? base * extra.rate : base;")],
        ["is read with optional chaining", files, body("return extra?.free ? 0 : base;")],
        ["is calculated with", files, body("return base * extra;"), breaks],
        ["has a member read", files, body("return base * extra.rate;"), breaks],
        ["is called", files, body("return extra(base);"), breaks],
        ["is handed to a local function that needs it", files, body("return scale(base, extra);"), breaks],
        [
            "throws when missing",
            files,
            body('if (!extra) throw new Error("extra is required");', "return base;"),
            breaks,
        ],
        [
            "has a type",
            { "price.ts": files["price.js"].replace("base)", "base: number)"), "buyer.ts": BUYER.replace(".js", "") },
            write(
                "price.ts",
                "export function cost(base: number, extra: string) {\n    return fetch(base, extra);\n}\n",
            ),
            /needs `\w+` -> (?:\S+ )*buyer\.ts:L2/,
        ],
    ]);
});

describe("module.exports below a regex with a brace", () => {
    const lib = (extra) =>
        `${extra}function cost(base) {\n    return base;\n}\nmodule.exports = {\n    cost: (...args) => cost(...args),\n};\n`;
    check([
        [
            "still exports",
            { "price.js": lib(""), "buyer.js": 'const price = require("./price");\nprice.cost(2);\n' },
            write("price.js", lib('const OPEN = /[{"]/;\n')),
        ],
    ]);
});

describe("a declaration file", () => {
    const files = (buyer) => ({
        "price.js": PRICE,
        "price.d.ts": "export function cost(base: number): number;\nexport function tax(base: number): number;\n",
        ...buyer,
    });
    const drop = edit("price.d.ts", "export function cost(base: number): number;\n", "");
    check([
        ["does not break JavaScript", files({ "buyer.js": BUYER }), drop],
        [
            "breaks TypeScript",
            { "price.d.ts": files()["price.d.ts"], "buyer.ts": BUYER.replace("./price.js", "./price") },
            drop,
            /cost is gone -> (?:\S+ )*buyer\.ts:L2/,
        ],
    ]);
});

/** The start of a test that finds the source folder from its own place. */
const VIEWER =
    'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nimport vm from "node:vm";\nconst DIR = new URL("../src/viewer/", import.meta.url).pathname;\n';
const LAYOUT =
    "export function place(node) {\n    return node;\n}\nexport function settle(node) {\n    return node;\n}\n";
const STATE = "export const state = {};\n";
const viewer = (file, text) => ({ "src/viewer/state.js": STATE, "src/viewer/layout.js": LAYOUT, [file]: text });
const removePlace = (repo) =>
    repo.write("src/viewer/layout.js", LAYOUT.slice(LAYOUT.indexOf("export function settle")));

describe("a module loaded from a computed path", () => {
    const load = (list, use) =>
        `${VIEWER}const url = (file) => join(DIR, file);\nexport async function run() {\n    const [${list}] = await Promise.all([\n        import(url("state.js")),\n        import(url("layout.js")),\n    ]);\n    return ${use};\n}\n`;
    const moved = viewer(
        "test/run.js",
        load("state, layout", "layout.place(state)").replace("../src/viewer/", "../src/other/"),
    );
    check([
        [
            "in a list",
            viewer("test/run.js", load("state, layout", "layout.place(state)")),
            removePlace,
            /place is gone -> (?:\S+ )*test\/run\.js:L11/,
        ],
        [
            "in a list that is unpacked twice",
            viewer("test/run.js", load("state, { place }", "place(state)")),
            removePlace,
            /place is gone -> (?:\S+ )*test\/run\.js:L7/,
        ],
        [
            "with too few arguments",
            viewer("test/run.js", load("state, layout", "layout.place(1)")),
            edit("src/viewer/layout.js", "place(node) {\n    return node", "place(node, by) {\n    return node * by"),
            /needs `\w+` -> (?:\S+ )*test\/run\.js:L11/,
        ],
        ["beside the edited one", viewer("test/run.js", load("state, layout", "state.place(layout)")), removePlace],
        ["in another folder", { ...moved, "src/other/layout.js": LAYOUT, "src/other/state.js": STATE }, removePlace],
        [
            "in a folder that is not known",
            viewer(
                "test/run.js",
                load("state, layout", "layout.place(state)").replace(
                    'new URL("../src/viewer/", import.meta.url).pathname',
                    "process.env.DIR",
                ),
            ),
            removePlace,
        ],
    ]);
});

test("a module loaded from a folder written in parts", async (t) => {
    const layout = LAYOUT.replace("place(", "placeNode(");
    const load =
        'import { join } from "node:path";\nconst DIR = join(process.cwd(), "src", "viewer");\nconst url = (file) => join(DIR, file);\nconst layout = await import(url("layout.js"));\nconst probe = { placeNode: layout.placeNode };\nexport const run = () => probe.placeNode(1);\n';
    const repo = await makeRepo(t, { "src/viewer/layout.js": layout, "test/run.js": load });
    assert.match(
        repo.write("src/viewer/layout.js", layout.slice(layout.indexOf("export function settle"))),
        /placeNode is gone -> (?:\S+ )*test\/run\.js:L5/,
    );
});

describe("a file that is run as text", () => {
    const run = (body) => `${VIEWER}const strip = (text) => text.replace(/^export /gm, "");\n${body}`;
    const files =
        'const code = ["state.js", "layout.js"].map((file) => strip(readFileSync(join(DIR, file), "utf8"))).join("\\n");\nconst context = vm.createContext({});\n';
    const expose = "vm.runInContext(`${code}\\nglobalThis.api = { state, place };`, context);\ncontext.api.place(1);\n";
    const inTest = (body) => viewer("test/run.test.js", run(body));
    const direct = 'const code = strip(readFileSync(new URL("../src/viewer/layout.js", import.meta.url), "utf8"));\n';
    const broken = (line) => new RegExp(`place is gone -> test\\/run\\.test\\.js:L${line}`);
    check([
        ["with others from a list", inTest(files + expose), removePlace, broken(8)],
        [
            "by its own path",
            inTest(`${direct}const context = vm.createContext({});\n${expose}`),
            removePlace,
            broken(8),
        ],
        [
            "through a function",
            inTest(`${direct}export const api = new Function(\`\${code}\\nreturn { place };\`)();\n`),
            removePlace,
            broken(7),
        ],
        [
            "with the name as a global",
            inTest(`${files}vm.runInContext(code, context);\ncontext.place(1);\n`),
            removePlace,
            broken(9),
        ],
        [
            "and only loses the word export",
            inTest(files + expose),
            edit("src/viewer/layout.js", "export function place", "function place"),
        ],
        [
            "while another file provides the name",
            { ...inTest(files + expose), "src/viewer/state.js": `${STATE}function place() {}\n` },
            removePlace,
        ],
        [
            "while the test provides the name",
            inTest(files + expose.replace("globalThis", "function place() {}\\nglobalThis")),
            removePlace,
        ],
        [
            "but the name belongs to something else",
            inTest(`${files}vm.runInContext(code, context);\nconst board = { place() {} };\nboard.place(1);\n`),
            removePlace,
        ],
        [
            "but is only read",
            inTest(`${direct}export const size = code.length;\nexport const api = { place: 1 };\n`),
            removePlace,
        ],
    ]);
    const header =
        'import { readFileSync } from "node:fs";\nimport vm from "node:vm";\nimport assert from "node:assert/strict";\nconst path = new URL("../src/layout.js", import.meta.url);\nconst code = readFileSync(path, "utf8").replace(/^export /gm, "");\n';
    const context = "const ctx = vm.createContext({});\nvm.runInContext(code, ctx);\n";
    const layout = (body, head = header) => ({
        "src/layout.js":
            "export function layout(node) {\n    return node;\n}\nexport function settle(node) {\n    return node;\n}\n",
        "test/l.test.js": head + body,
    });
    const arrange = edit("src/layout.js", "function layout", "function arrange");
    check(
        Object.entries({
            "has the name in its file name":
                'const ctx = vm.createContext({});\nvm.runInContext(code, ctx, { filename: "layout.js" });\nassert.equal(ctx.settle(1), 1);\n',
            "is read inside the call":
                'const ctx = vm.createContext({});\nvm.runInContext(readFileSync(new URL("../src/layout.js", import.meta.url), "utf8").replace(/^export /gm, ""), ctx);\n',
            "gets the name from its sandbox":
                "const ctx = vm.createContext({ layout: (n) => n });\nvm.runInContext(`${code}\\nglobalThis.out = settle(layout(1));`, ctx);\nctx.layout(1);\n",
            "gets the name as a parameter":
                'const run = new Function("layout", `${code}\\nreturn settle(layout(1));`);\nassert.equal(run((n) => n), 1);\n',
            "gets the name from an import":
                'import { layout } from "./stubs.js";\nvm.runInNewContext(`${code}\\nlayout(1);`, { layout, console });\n',
            "gets the name set on its context":
                "const ctx = vm.createContext({});\nctx.layout = (n) => n;\nvm.runInContext(code, ctx);\nassert.equal(ctx.layout(1), 1);\n",
            "has another context with the name": `${context}const other = vm.createContext({ ["lay" + "out"]: () => 2 });\nassert.equal(other.layout(), 2);\n`,
            "is checked for not having the name": `${context}assert.equal(vm.runInContext("typeof layout", ctx), "undefined");\n`,
            "has the name in a message":
                'const ctx = vm.createContext({});\nvm.runInContext(`${code}\\nif (settle(1) !== 1) throw new Error("layout is broken");`, ctx);\n',
            "is not what the eval runs":
                'assert.ok(!code.includes("eval"));\nassert.ok(eval("({ get layout() { return 1; } })"));\n',
        }).map(([name, body]) => [`that ${name}`, layout(body), arrange]),
    );
    check(
        Object.entries({
            "returns the name": [
                "const layout = new Function(`${code}\\nreturn layout;`)();\nassert.equal(layout(1), 1);\n",
                6,
            ],
            "is asked for the name": [
                `${context}const layout = vm.runInContext("layout", ctx);\nassert.equal(layout(1), 1);\n`,
                8,
            ],
            "runs in an object that becomes a context": [
                "const sandbox = {};\nvm.createContext(sandbox);\nvm.runInContext(code, sandbox);\nassert.equal(sandbox.layout(1), 1);\n",
                9,
            ],
            "runs in a new context": [
                "const sandbox = {};\nvm.runInNewContext(code, sandbox);\nassert.equal(sandbox.layout(1), 1);\n",
                8,
            ],
            "has its context unpacked": [`${context}const { layout } = ctx;\nassert.equal(layout(1), 1);\n`, 8],
        }).map(([name, [body, line]]) => [
            `that ${name}`,
            layout(body),
            arrange,
            new RegExp(`layout is gone -> test/l\\.test\\.js:L${line}`),
        ]),
    );
    test("is reported at the end of the turn, until it is fixed", async (t) => {
        const repo = await makeRepo(t, inTest(files + expose));
        removePlace(repo);
        assert.match(repo.stop(), /test\/run\.test\.js:L8 place is gone/);
        repo.claude.prompt_id = "prompt-2";
        repo.edit("src/viewer/layout.js", "settle(node)", "settle(node, by = 1)");
        repo.write(
            "test/run.test.js",
            run(files + expose.replace("state, place", "state").replace("api.place(1)", "api.state")),
        );
        assert.equal(repo.stop(), "");
    });
});

describe("a module variable", () => {
    const plugin = 'export function setup() {\n    return 1;\n}\nexport const name = "x";\n';
    const load = 'await import("./plugin.js")',
        rename = edit("plugin.js", "setup", "start");
    const at = (line) => new RegExp(`setup is gone -> (?:\\S+ )*loader\\.\\w+:L${line}`);
    const uses = (cases) =>
        check(
            cases.map(([name, text, line]) => [
                name,
                { "plugin.js": plugin, "loader.jsx": text },
                rename,
                line && at(line),
            ]),
        );
    uses([
        [
            "is null when the load fails",
            `let p;\ntry {\n    p = ${load};\n} catch {\n    p = null;\n}\nexport const run = () => p.setup();\n`,
            7,
        ],
        [
            "is cleared by a reset function",
            `let p = null;\nexport async function get() {\n    if (!p) p = ${load};\n    return p.setup();\n}\nexport function reset() {\n    p = null;\n}\nexport const run = () => p.setup();\n`,
            4,
        ],
        [
            "shares its name with a local of another function",
            'const p = require("./plugin.js");\nexport function first(list) {\n    const p = list[0];\n    return p.setup();\n}\nexport function second() {\n    return p.setup();\n}\n',
            7,
        ],
        [
            "is passed as a prop",
            'const theme = require("./plugin.js");\nexport function App() {\n    return (\n        <Provider\n            theme={theme}\n        >\n            <Box color={theme.setup()} />\n        </Provider>\n    );\n}\n',
            7,
        ],
        [
            "shares its name with a query string",
            'const plugin = require("./plugin.js");\nfetch("/api?plugin=tax");\nplugin.setup();\n',
            3,
        ],
        [
            "is a callback parameter with a body",
            'import("./plugin.js").then((mod) => {\n    console.log("ready");\n    mod.setup();\n});\n',
            3,
        ],
        ["is a callback parameter that is used twice", 'import("./plugin.js").then((m) => m.name + m.setup());\n', 1],
        [
            "comes from a loader with a callback",
            'const load = () => import("./plugin.js");\nexport const run = () => load().then((m) => m.setup());\n',
            2,
        ],
        [
            "comes from an awaited loader",
            'const load = () => import("./plugin.js");\nexport const run = async () => (await load()).setup();\n',
            2,
        ],
        [
            "has another callback with the same parameter",
            'import("./plugin.js").then((m) => m.name);\nimport("./other.js").then((m) => m.setup());\n',
        ],
        [
            "is imported whole and unpacked later",
            'import * as plugin from "./plugin.js";\n\nconst { name, setup } = plugin;\nsetup(name);\n',
            4,
        ],
        [
            "is used after a text at the left edge",
            `export async function run(load) {\n    const plugin = ${load};\n    const doc = load(\`\nitems:\n  - a\n\`);\n    return plugin.setup(doc);\n}\n`,
            7,
        ],
        [
            "is an index beside an unpacked list",
            'const plugin = require("./plugin.js");\nexport function run(items) {\n    const totals = {};\n    for (const [id, qty] of items) {\n        totals[plugin.setup(id)] = qty;\n    }\n    return totals;\n}\n',
            5,
        ],
        [
            "is named in a test title",
            'const plugin = require("./plugin.js");\ntest("wait for plugin in time", () => {\n    plugin.setup();\n});\n',
            3,
        ],
        [
            "is a key of an unpacked parameter",
            'const plugin = require("./plugin.js");\nexport function run({ plugin: name }) {\n    return plugin.setup(name);\n}\n',
            3,
        ],
        [
            "is part of a default value",
            'const plugin = require("./plugin.js");\nexport function run(deps = { plugin }) {\n    return plugin.setup(deps);\n}\n',
            3,
        ],
        [
            "is asserted to have the member",
            `import assert from "node:assert";\nconst plugin = ${load};\nassert.equal(typeof plugin.setup, "function");\nassert.equal(plugin.setup(), 1);\n`,
            3,
        ],
        [
            "is expected to have the member",
            `const plugin = ${load};\ntest("has it", () => expect(typeof plugin.setup).toBe("function"));\ntest("works", () => {\n    plugin.setup();\n});\n`,
            2,
        ],
        ["is called only if it has the member", `const p = ${load};\np.setup?.();\n`],
        ["is checked with typeof", `const p = ${load};\nif (typeof p.setup === "function") p.setup();\n`],
        ["is checked with in", `const p = ${load};\nif ("setup" in p) p.setup();\n`],
        ["is checked first", `const p = ${load};\nif (p.setup) p.setup();\n`],
        [
            "shares its name with a parameter",
            `export async function a() {\n    const plugin = ${load};\n    return plugin.name;\n}\nexport const b = (list) => list.forEach((plugin) => plugin.setup());\nexport function c(plugin) {\n    return plugin.setup();\n}\nexport function d(list) {\n    for (const plugin of list) plugin.setup();\n}\n`,
        ],
    ]);
    const PRICE_LUAU =
        "local Price = {}\nfunction Price.setup(x)\n    return x\nend\nfunction Price.name()\n    return 1\nend\nreturn Price\n";
    const shop = (line) => ({
        "src/Price.luau": PRICE_LUAU,
        "src/Shop.luau": `local Price = require(script.Parent.Price)\n${line}\nlocal Shop = {}\nfunction Shop.buy()\n    return Price.setup(1)\nend\nreturn Shop\n`,
    });
    const python = (file, text) => ({
        [file]: "def setup():\n    return 1\n\ndef name():\n    return 2\n",
        "loader.py": `import importlib\n${text}`,
    });
    const built = (from, more = "") => ({
        "src/plugin.js": plugin,
        "test/build.test.js": `import { mkdtempSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\nimport { name } from "../src/plugin.js";\n${from}\nawait build({ from: "../src", to: out });\n${more}const built = await import(join(out, "plugin.js"));\nbuilt.setup(name);\n`,
    });
    check([
        [
            "is put in a Luau table",
            shop("local deps = { Price = Price }"),
            edit("src/Price.luau", "setup", "start"),
            /Shop\.luau:L5/,
        ],
        [
            "is a Luau table field",
            shop('local App = {\n\tPrice = Price.setup(2),\n\tName = "x",\n}'),
            edit("src/Price.luau", "setup", "start"),
            /Shop\.luau:L3/,
        ],
        [
            "names a Luau type",
            {
                ...shop(""),
                "src/Shop.luau":
                    "local Price = require(script.Parent.Price)\nlocal function run(o: Price.Options)\n\treturn Price.setup(o)\nend\nreturn run\n",
            },
            edit("src/Price.luau", "setup", "start"),
            /Shop\.luau:L3/,
        ],
        [
            "is asserted to have a Python member",
            python(
                "tax.py",
                'mod = importlib.import_module("tax")\n\ndef test_has():\n    assert hasattr(mod, "setup")\n\ndef test_works():\n    assert mod.setup() == 1\n',
            ),
            edit("tax.py", "setup", "start"),
            /⚠ .*loader\.py:L8/,
        ],
        [
            "has a Luau method that takes a table",
            shop("Price:Configure({ rate = 2 })"),
            edit("src/Price.luau", "setup", "start"),
            /Shop\.luau:L5/,
        ],
        [
            "comes from a relative Python module",
            python("plugins/tax.py", 'mod = importlib.import_module(".tax", package="plugins")\nmod.setup()\n'),
            edit("plugins/tax.py", "setup", "start"),
            /⚠ .*loader\.py:L3/,
        ],
        [
            "comes from a Python module of every plugin",
            python(
                "plugins/tax/main.py",
                'for n in ["tax"]:\n    mod = importlib.import_module(f"plugins.{n}.main")\n    mod.setup()\n',
            ),
            edit("plugins/tax/main.py", "setup", "start"),
            /⚠ .*loader\.py:L4/,
        ],
        [
            "comes from a temporary folder",
            built('const out = mkdtempSync(join(tmpdir(), "build-"));'),
            edit("src/plugin.js", "setup", "start"),
        ],
        [
            "comes from a build folder",
            built('const out = process.env.OUT ?? "dist";'),
            edit("src/plugin.js", "setup", "start"),
        ],
    ]);
});

test("names a broken place once", async (t) => {
    const repo = await makeRepo(t, {
        "price.js": PRICE,
        "load.js":
            'export async function run() {\n    const price = await import("./price.js");\n    return price.cost(1);\n}\n',
    });
    assert.equal(repo.edit("price.js", "cost(base)", "total(base)").match(/load\.js:L3/g).length, 1);
});

/** Processor time of this process, which other programs on the computer do not change. */
const cpuMs = () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
};

test("a caller with many loops takes no longer than its size", async (t) => {
    const loops = "for (const [a, b] of list) {\n  price.tax(a, b)\n}\n".repeat(1500);
    const repo = await makeRepo(t, {
        "price.js":
            "export function cost(base) {\n    return base;\n}\nexport function tax(a, b) {\n    return a + b;\n}\n",
        "buyer.js": `const price = require("./price.js")\n${loops}price.cost(2)\n`,
    });
    const start = cpuMs();
    assert.match(repo.edit("price.js", "cost(base)", "total(base)"), /buyer\.js:L4502/);
    assert.ok(cpuMs() - start < 600);
});

test("a caller with many strings takes no longer than its size", async (t) => {
    const words = Array.from({ length: 5000 }, (_, i) => `    "w${i}", "z${i}",\n`).join("");
    const repo = await makeRepo(t, {
        "src/price.js": PRICE,
        "test/buyer.js": `import { join } from "node:path";\nconst DIR = new URL("../src/", import.meta.url).pathname;\nconst url = (file) => join(DIR, file);\nconst price = await import(url("price.js"));\nexport const words = [\n${words}];\nprice.cost();\n`,
    });
    const start = cpuMs();
    assert.match(repo.edit("src/price.js", "cost(base)", "total(base)"), /test\/buyer\.js:L5007/);
    assert.ok(cpuMs() - start < 300);
});

test("a large caller takes no longer than its size", async (t) => {
    const row = (_, i) => `    { id: ${i}, label: "a generated row", value: price.RATE + ${i} },\n`;
    const table = (rows) =>
        `import * as price from "./price.js";\nexport const rows = [\n${Array.from({ length: rows }, row).join("")}];\nexport const first = price.cost(1, 2);\n`;
    const repo = await makeRepo(t, { "price.js": PRICE, "buyer.js": table(8000) });
    const start = cpuMs();
    addRate()(repo);
    assert.ok(cpuMs() - start < 600);
});

for (const [language, files, before, after, broken] of [
    [
        "Rust",
        {
            "Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\n',
            "src/lib.rs": "mod cost;\nmod buyer;\n",
            "src/cost.rs": "pub(crate) fn cost(b: u32) -> u32 {\n    b\n}\n",
            "src/buyer.rs": "use crate::cost::cost;\n\npub fn pay() -> u32 {\n    cost(2)\n}\n",
        },
        "pub(crate) fn cost(b: u32) -> u32 {\n    b\n}\n",
        'fn cost(b: u32) -> u32 {\n    b\n}\n\n#[test]\nfn is_right() {\n    assert!(cost(1) > 0, "cost is wrong, see cost");\n}\n',
        /cost is private now -> src\/buyer\.rs:L1/,
    ],
    [
        "Go",
        { "go.mod": "module ex\n", "cost.go": GO_COST, "main.go": GO_COST.replace(/func[^]*/, "var paid = Cost(2)\n") },
        "func Cost(b int) int {",
        'var label = "Cost"\n\nfunc Total(b int) int {',
        /Cost is gone -> main\.go:L3/,
    ],
])
    test(`a string with the name does not define it in ${language}`, async (t) => {
        const repo = await makeRepo(t, files);
        assert.match(repo.edit(language === "Go" ? "cost.go" : "src/cost.rs", before, after), broken);
    });
