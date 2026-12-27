/** What the hooks say after a shell command took files away. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { buildGraph } from "../../src/graph/build.js";
import { makeRepo } from "../helpers/hook-repo.js";

const PROJECT = {
    "src/price.ts": 'export function cost(base: number) {\n    return base;\n}\nexport const label = "Price";\n',
    "src/buyer.ts": 'import { cost } from "./price";\n\nexport const pay = () => cost(1);\n',
    "src/sign.ts": 'import { label } from "./price";\n\nexport const sign = label;\n',
    "src/shop/cart.ts": 'import { pay } from "../buyer";\n\nexport const cart = pay();\n',
};

async function repoAfter(t, command) {
    const repo = await makeRepo(t, PROJECT, { commit: true });
    repo.prompt("Clean up the prices");
    execFileSync("bash", ["-c", command], { cwd: repo.root });
    return { repo, note: repo.postTool("Bash", { command }, { stdout: "", stderr: "", interrupted: false }) };
}

for (const command of [
    "rm src/price.ts",
    "git rm -q src/price.ts",
    "mv src/price.ts src/prices.ts",
    "git mv src/price.ts src/prices.ts",
    "cd src && rm -f price.ts",
    "rm src/pri*.ts",
]) {
    test(`\`${command}\` breaks the uses of the file`, async (t) => {
        const { note } = await repoAfter(t, command);
        assert.match(note, /cost is gone -> src\/buyer\.ts:L1, src\/buyer\.ts:L3/);
        assert.match(note, /label is gone -> src\/sign\.ts:L1, src\/sign\.ts:L3/);
    });
}

test("the end of the turn names only the uses that still look for a moved file", async (t) => {
    const { repo } = await repoAfter(t, "git mv src/price.ts src/prices.ts");
    repo.edit("src/buyer.ts", "./price", "./prices");
    await buildGraph(repo.root, { quiet: true });
    const reason = repo.stop();
    assert.match(reason, /src\/sign\.ts:L1 label is gone/);
    assert.doesNotMatch(reason, /buyer/);
});

test("a turn that corrects every use of a moved file ends", async (t) => {
    const { repo } = await repoAfter(t, "git mv src/price.ts src/prices.ts");
    repo.edit("src/buyer.ts", "./price", "./prices");
    repo.edit("src/sign.ts", "./price", "./prices");
    assert.equal(repo.stop().trim(), "");
});

for (const [what, command] of [
    ["a file that nobody uses", "rm src/shop/cart.ts"],
    ["a folder with all users in it", "git mv src lib"],
    ["a file that moves to its place in a folder", "mkdir src/price && git mv src/price.ts src/price/index.ts"],
    ["a file that gets another ending", "git mv src/price.ts src/price.tsx"],
    ["a file that comes back", "mv src/price.ts /dev/shm/$$.ts && mv /dev/shm/$$.ts src/price.ts"],
]) {
    test(`${what} breaks nothing`, async (t) => {
        const { repo, note } = await repoAfter(t, command);
        assert.equal(note, "");
        assert.equal(repo.stop().trim(), "");
    });
}
