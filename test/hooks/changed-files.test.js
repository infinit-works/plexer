/** What the hooks notice after a shell command, whatever the command says. */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { makeRepo } from "../helpers/hook-repo.js";

const PRICE = "export function cost(base) {\n    return base * 2;\n}\n";
const SHOP = {
    "src/price.js": PRICE,
    "src/buyer.js": 'import { cost } from "./price.js";\n\nexport const pay = (cart) => cost(cart.total);\n',
    "edit.py":
        'p = "src/price.js"\ns = open(p).read()\nopen(p, "w").write(s.replace("function cost", "function total"))\n',
    "package.json": '{ "name": "shop", "type": "module" }\n',
};
const BROKEN = "⚠ contract break: cost is gone -> src/buyer.js:L1, src/buyer.js:L3";
const RENAME = "sed -i 's/function cost/function total/' src/price.js";

const shop = (t, files = {}) => makeRepo(t, { ...SHOP, ...files }, { commit: true });
const stopReason = (repo) => JSON.parse(repo.stop().trim() || "{}").reason ?? "";
const git = (repo, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo.root });

describe("an edit is noticed when it is made by", () => {
    for (const [name, command] of [
        ["a script file", "python3 edit.py"],
        ["a script that is part of the command", `python3 - <<'EOF'\n${SHOP["edit.py"]}EOF`],
        [
            "a node script",
            `node -e 'const fs = require("fs"), dir = "src"; for (const f of fs.readdirSync(dir)) if (f[0] === "p") fs.writeFileSync(dir + "/" + f, fs.readFileSync(dir + "/" + f, "utf8").replace("function cost", "function total"))'`,
        ],
        [
            "a patch",
            `printf '%s\\n' '--- a/src/price.js' '+++ b/src/price.js' '@@ -1 +1 @@' '-export function cost(base) {' '+export function total(base) {' | git apply --unidiff-zero`,
        ],
        [
            "a file that keeps its old time",
            `cp src/price.js /dev/shm/$$ && ${RENAME} && touch -d '2020-01-01' src/price.js; rm /dev/shm/$$`,
        ],
        [
            "a file that takes its place",
            "sed 's/function cost/function total/' src/price.js > src/new && mv src/new src/price.js",
        ],
        ["a script whose command goes on", "python3 edit.py && node --version"],
        ["a command between a stash and its return", `echo >> package.json; git stash -q; git stash pop -q; ${RENAME}`],
    ])
        test(name, async (t) => {
            const repo = await shop(t);
            assert.equal(repo.shell(command), BROKEN);
            assert.match(stopReason(repo), /src\/buyer\.js:L1 cost is gone/);
        });

    test("a command that fails afterwards", async (t) => {
        const repo = await shop(t);
        assert.equal(repo.shell("python3 edit.py", { isError: true }), BROKEN);
    });

    test("a script when Plexer has already read the new code", async (t) => {
        const repo = await shop(t);
        const note = await repo.shell("python3 edit.py", {
            during: async (finish) => {
                await buildGraph(repo.root, { quiet: true });
                return finish();
            },
        });
        assert.equal(note, BROKEN);
        assert.match(stopReason(repo), /src\/buyer\.js:L1 cost is gone/);
    });

    test("one of two commands that run at the same time", async (t) => {
        const repo = await shop(t, {
            "src/tax.js": "export const tax = 1;\n",
            "src/due.js": 'export { tax } from "./tax.js";\n',
        });
        let inner;
        const outer = repo.shell("true", {
            during: (finish) => {
                inner = repo.shell("sed -i 's/const tax/const vat/' src/tax.js");
                return finish();
            },
        });
        assert.match(inner, /tax is gone -> src\/due\.js:L1/);
        assert.equal(outer, "", "the other command does not repeat it");
    });
});

test("a file that a script deletes is noticed, also when Plexer has already read the new state", async (t) => {
    for (const isRead of [false, true]) {
        const repo = await shop(t);
        const note = await repo.shell(`python3 -c 'import os; os.remove("src/price.js")'`, {
            during: async (finish) => {
                if (isRead) await buildGraph(repo.root, { quiet: true });
                return finish();
            },
        });
        assert.equal(note, BROKEN);
    }
});

test("Antigravity gets the same note", async (t) => {
    const repo = await shop(t);
    const agy = {
        conversationId: "conversation",
        workspacePaths: [repo.root],
        cwd: repo.root,
        toolCall: { name: "run_command", args: { CommandLine: "python3 edit.py" } },
    };
    dispatchHostEvent("agy-pre-tool", agy, repo.opts);
    execFileSync("python3", ["edit.py"], { cwd: repo.root });
    dispatchHostEvent("agy-post-tool", agy, repo.opts);
    assert.ok(repo.opts.sessionStore.get("conversation").pendingAdvisory.includes(BROKEN));
});

test("many changed files are checked together", async (t) => {
    const names = Array.from({ length: 12 }, (_, i) => `part${i}`);
    const repo = await shop(
        t,
        Object.fromEntries([
            ...names.map((name) => [`src/${name}.js`, `export function ${name}(a) {\n    return a;\n}\n`]),
            ["src/all.js", 'import { part11 } from "./part11.js";\n\nexport const all = part11(1);\n'],
        ]),
    );
    const note = repo.shell("sed -i 's/function part/function piece/' src/part*.js");
    assert.equal(note, "⚠ contract break: part11 is gone -> src/all.js:L1, src/all.js:L3");
    assert.match(stopReason(repo), /src\/all\.js:L1 part11 is gone/);
});

describe("nothing is said about", () => {
    for (const [name, command] of [
        ["a command that changes nothing", "ls src && touch src/price.js"],
        ["a script that changes a function and its users", "sed -i 's/cost/total/' src/*.js"],
        ["a formatter", "sed -i 's/    /  /' src/*.js"],
        ["another branch", "git checkout -q other"],
        ["a merge", "git merge -q other"],
        ["a change that is put aside", `${RENAME}; git stash -q`],
        ["a file that was moved away and back", "mv src/price.js x && mv x src/price.js"],
    ])
        test(name, async (t) => {
            const repo = await shop(t);
            git(repo, "checkout", "-qb", "other");
            writeFileSync(join(repo.root, "src/price.js"), PRICE.replaceAll("cost", "total"));
            writeFileSync(join(repo.root, "src/buyer.js"), SHOP["src/buyer.js"].replaceAll("cost", "total"));
            git(repo, "commit", "-qam", "rename", "--no-gpg-sign");
            git(repo, "checkout", "-q", "-");
            await buildGraph(repo.root, { quiet: true });
            assert.equal(repo.shell(command), "");
            assert.equal(repo.stop().trim(), "");
        });

    test("a break that is put aside and comes back", async (t) => {
        const repo = await shop(t);
        assert.equal(repo.shell(RENAME), BROKEN);
        assert.equal(repo.shell("git stash -q; ls src; git stash pop -q"), "");
        assert.match(readFileSync(join(repo.root, "src/price.js"), "utf8"), /total/);
        assert.match(stopReason(repo), /src\/buyer\.js:L1/);
    });

    test("an edit of the edit tool that a command comes after", async (t) => {
        const repo = await shop(t);
        assert.equal(repo.edit("src/price.js", "function cost", "function total"), BROKEN);
        assert.equal(repo.shell("ls"), "");
    });
});
