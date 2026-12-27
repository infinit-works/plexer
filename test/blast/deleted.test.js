/** Who used something that an edit just deleted. The index no longer has it, so the users come from their own text. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { blastRadiusIn, warmBlastGrammars } from "../../src/blast/blast.js";
import { changedFiles } from "../../src/blast/diff.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { makeTrackedTempDir, writeFilesAndCommit } from "../helpers/git-fixture.js";

after(() => closeSqliteStores());

/** The definitions that `blast` names after `file` got a new text. */
async function usersAfter(t, files, file, text) {
    const root = makeTrackedTempDir(t);
    writeFilesAndCommit(root, files);
    writeFileSync(join(root, file), text);
    await buildGraph(root, { graphOnly: true });
    const contextDir = contextDirFor(root),
        graph = loadGraphCached(contextDir),
        { files: changed, basis, baseRef } = changedFiles(root);
    await warmBlastGrammars(changed, graph);
    return blastRadiusIn(graph, contextDir, changed, basis, 1, { rootDir: root, baseRef })
        .impacted.map((hit) => hit.id)
        .sort();
}

const GO = {
    "go.mod": "module example.com/shop\n",
    "price/price.go":
        "package price\n\ntype Rate struct{ Value int }\n\nfunc (r Rate) Apply(base int) int { return base * r.Value }\n\nfunc Cost(base int) int { return base }\n",
    "price/total.go": "package price\n\nfunc Total() int { return Cost(2) }\n",
    "price/zone.go": "package price\n\nfunc Zone() int { return 1 }\n",
    "main.go":
        'package main\n\nimport "example.com/shop/price"\n\nfunc main() { println(price.Cost(2), price.Zone()) }\n\nfunc apply(r price.Rate) int { return r.Apply(3) }\n\nfunc Cost() int { return 1 }\n\nfunc own() int { return Cost() }\n',
};

const PYTHON = {
    "shop/__init__.py": "",
    "shop/price.py":
        "class Rate:\n    def apply(self, base):\n        return base\n\n    def zone(self):\n        return 1\n\ndef cost(base):\n    return base\n\ndef tax(base):\n    return base\n",
    "shop/app.py":
        "from .price import cost as price_of, Rate\nfrom . import price\n\ndef main():\n    return price_of(2)\n\ndef other():\n    return price.cost(2)\n\ndef apply(rate: Rate):\n    return rate.apply(2)\n\ndef own(cost):\n    return cost(2)\n",
};

const TYPESCRIPT = {
    "src/price.ts":
        "export class Rate {\n  apply(base: number) { return base; }\n  zone() { return 1; }\n}\nexport const cost = (base: number) => base;\nexport function tax(base: number) { return base; }\nexport interface Options { fast: boolean }\n",
    "src/index.ts": "export { cost as priceOf } from './price';\nexport * from './price';\n",
    "src/app.ts":
        "import { cost, Rate } from './price';\nimport * as price from './price';\nimport type { Options } from './price';\nexport function main() { return cost(2); }\nexport function other() { return price.cost(2); }\nexport function apply(rate: Rate) { return rate.apply(2); }\nexport function own(cost: (n: number) => number) { return cost(2); }\nexport function start(options: Options) { return options; }\n",
};

const RUST = {
    "Cargo.toml": '[package]\nname = "shop"\nversion = "0.1.0"\n',
    "src/price.rs":
        "pub struct Rate;\nimpl Rate {\n    pub fn apply(&self, base: u32) -> u32 { base }\n    pub fn zone(&self) -> u32 { 1 }\n}\npub fn cost(base: u32) -> u32 { base }\npub fn tax(base: u32) -> u32 { base }\n",
    "src/lib.rs": "pub mod price;\npub mod app;\n",
    "src/app.rs":
        "use crate::price::{self, cost as price_of, Rate};\npub fn main() -> u32 { price_of(2) }\npub fn other() -> u32 { price::cost(2) }\npub fn apply(rate: &Rate) -> u32 { rate.apply(2) }\npub fn own(cost: fn(u32) -> u32) -> u32 { cost(2) }\n",
};

const JAVA = {
    "src/shop/price/Rate.java":
        "package shop.price;\npublic class Rate {\n    public int apply(int base) { return base; }\n    public int zone() { return 1; }\n    public static int cost(int base) { return base; }\n}\n",
    "src/shop/price/Tax.java": "package shop.price;\npublic class Tax {}\n",
    "src/shop/price/Total.java":
        "package shop.price;\nclass Total {\n    int all() { return Rate.cost(2); }\n    Tax tax() { return new Tax(); }\n}\n",
    "src/shop/App.java":
        "package shop;\nimport shop.price.Rate;\nimport shop.price.Tax;\nclass App {\n    int main() { return Rate.cost(2); }\n    Rate rate;\n    int run() { return rate.apply(2); }\n    int zone() { return rate.zone(); }\n    int own() { return cost(2); }\n    int cost(int base) { return base; }\n    Object tax() { return new Tax(); }\n}\n",
};

// Everything that names the class `Rate` counts as well, because its text changed.
describe("users of a deleted definition", () => {
    const cases = [
        [
            "a Go function",
            GO,
            "price/price.go",
            GO["price/price.go"].replace(/func Cost.*\n/, ""),
            ["main.go", "main.go#main", "price/total.go#Total"],
        ],
        ["a Go function of another file in the package", GO, "price/zone.go", "package price\n", ["main.go#main"]],
        [
            "a Go method",
            GO,
            "price/price.go",
            GO["price/price.go"].replace(/func \(r Rate.*\n/, ""),
            ["main.go", "main.go#apply"],
        ],
        [
            "a Python function",
            PYTHON,
            "shop/price.py",
            PYTHON["shop/price.py"].replace(/def cost.*\n.*\n/, ""),
            ["shop/app.py", "shop/app.py#main", "shop/app.py#other"],
        ],
        [
            "a Python method",
            PYTHON,
            "shop/price.py",
            PYTHON["shop/price.py"].replace(/ +def apply.*\n.*\n/, ""),
            ["shop/app.py", "shop/app.py#apply"],
        ],
        [
            "a TypeScript function",
            TYPESCRIPT,
            "src/price.ts",
            TYPESCRIPT["src/price.ts"].replace(/export const cost.*\n/, ""),
            ["src/app.ts", "src/app.ts#main", "src/app.ts#other", "src/index.ts"],
        ],
        [
            "a TypeScript method",
            TYPESCRIPT,
            "src/price.ts",
            TYPESCRIPT["src/price.ts"].replace(/ +apply.*\n/, ""),
            ["src/app.ts", "src/app.ts#apply", "src/index.ts"],
        ],
        [
            "a TypeScript type",
            TYPESCRIPT,
            "src/price.ts",
            TYPESCRIPT["src/price.ts"].replace(/export interface.*\n/, ""),
            ["src/app.ts", "src/app.ts#start", "src/index.ts"],
        ],
        [
            "a Rust function",
            RUST,
            "src/price.rs",
            RUST["src/price.rs"].replace(/pub fn cost.*\n/, ""),
            ["src/app.rs", "src/app.rs#main", "src/app.rs#other", "src/lib.rs"],
        ],
        [
            "a Rust method",
            RUST,
            "src/price.rs",
            RUST["src/price.rs"].replace(/ +pub fn apply.*\n/, ""),
            ["src/app.rs", "src/app.rs#apply", "src/lib.rs"],
        ],
        [
            "a Java method",
            JAVA,
            "src/shop/price/Rate.java",
            JAVA["src/shop/price/Rate.java"].replace(/ +public int apply.*\n/, ""),
            [
                "src/shop/App.java",
                "src/shop/App.java#App.main",
                "src/shop/App.java#App.rate",
                "src/shop/App.java#App.run",
                "src/shop/price/Total.java#Total.all",
            ],
        ],
        [
            "a static Java method",
            JAVA,
            "src/shop/price/Rate.java",
            JAVA["src/shop/price/Rate.java"].replace(/ +public static.*\n/, ""),
            [
                "src/shop/App.java",
                "src/shop/App.java#App.main",
                "src/shop/App.java#App.rate",
                "src/shop/price/Total.java#Total.all",
            ],
        ],
        [
            "a Java class",
            JAVA,
            "src/shop/price/Tax.java",
            "package shop.price;\n",
            ["src/shop/App.java", "src/shop/App.java#App.tax", "src/shop/price/Total.java#Total.tax"],
        ],
    ];
    for (const [name, files, file, text, expected] of cases) {
        test(name, async (t) => assert.deepEqual(await usersAfter(t, files, file, text), expected));
    }
});
