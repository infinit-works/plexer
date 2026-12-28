/** What the hooks notice after a shell command, whatever the command says. */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import {
    changesOfCommand,
    isProvablyReadOnlyCommand,
    noteCommand,
    registerWatchEpochProvider,
} from "../../src/hooks/engine/post-tool/changed-files.js";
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

describe("commands do not get mixed up", () => {
    test("a deleted file is reported once", async (t) => {
        const repo = await shop(t);
        assert.equal(repo.shell("rm src/price.js"), BROKEN);
        assert.equal(repo.shell("ls"), "");
        repo.prompt("What is next?");
        assert.equal(repo.shell("touch src/new.js"), "");
        assert.equal(repo.stop().trim(), "");
    });

    test("a turn that ends while a command runs", async (t) => {
        const repo = await shop(t);
        const note = repo.shell(RENAME, {
            during: (finish) => {
                repo.stop();
                return finish();
            },
        });
        assert.equal(note, BROKEN);
    });

    test("two at the same time from a host that gives them no id", async (t) => {
        const repo = await shop(t);
        const send = (event) =>
            dispatchHostEvent(
                event,
                { ...repo.claude, tool_name: "Bash", tool_input: { command: "x" }, tool_response: {} },
                repo.opts,
            );
        send("pre-tool-use");
        execFileSync("bash", ["-c", `${RENAME}; sleep 0.05`], { cwd: repo.root });
        send("pre-tool-use");
        assert.match(send("post-tool-use"), /cost is gone/);
        execFileSync("bash", ["-c", "rm src/buyer.js"], { cwd: repo.root });
        assert.doesNotMatch(send("post-tool-use"), /cost is gone/);
        send("pre-tool-use");
        assert.doesNotMatch(send("post-tool-use"), /cost is gone/);
    });

    test("a break found among many files is not repeated by the next edit", async (t) => {
        const names = Array.from({ length: 9 }, (_, i) => `part${i}`);
        const repo = await shop(
            t,
            Object.fromEntries([
                ...names.map((name) => [`src/${name}.js`, `export function ${name}(a) {\n    return a;\n}\n`]),
                ["src/all.js", 'import { part0 } from "./part0.js";\n\nexport const all = part0(1);\n'],
            ]),
        );
        assert.match(repo.shell("sed -i 's/function part/function piece/' src/part*.js"), /part0 is gone/);
        assert.doesNotMatch(repo.shell("sed -i 's/return a/return a + 1/' src/part0.js"), /part0 is gone/);
    });
});

for (const [name, from] of [
    ["another project", "a"],
    ["a project below a folder without an index", ""],
])
    test(`an edit in ${name} that the command ends in is noticed`, async (t) => {
        const repo = await shop(t),
            other = await makeRepo(t, { "x.js": "export const x = 1;\n" });
        const start = from ? other.root : dirname(repo.root);
        repo.claude.cwd = repo.root;
        assert.equal(repo.shell(`cd ${repo.root} && ${RENAME}`, { cwd: start }), BROKEN);
    });

test("thousands of changed files are answered in time, and likely breaks come first", async (t) => {
    const repo = await shop(
        t,
        Object.fromEntries(
            Array.from({ length: 2000 }, (_, i) => [`src/m${i}.js`, `export function m${i}(a) {\n    return a;\n}\n`]),
        ),
    );
    const start = performance.now();
    const note = repo.shell(`${RENAME}; find src -name 'm*.js' | xargs sed -i 's/return a/return a + 1/'`);
    assert.ok(performance.now() - start < 6000, `${performance.now() - start} ms`);
    assert.match(note, /cost is gone.*\n.*Not checked: /);
});

test("a generated file with thousands of functions is answered in time", async (t) => {
    const code = (sum) =>
        Array.from({ length: 3000 }, (_, i) => `export function f${i}(a) {\n    return a + ${i + sum};\n}\n`).join("");
    const repo = await shop(t, { "src/made.js": code(0) });
    let took;
    repo.shell("true", {
        during: (finish) => {
            writeFileSync(join(repo.root, "src/made.js"), code(1));
            const start = performance.now();
            finish();
            took = performance.now() - start;
        },
    });
    assert.ok(took < 2000, `${took} ms`);
});

describe("read-only fast path and watchEpoch optimization", () => {
    test("isProvablyReadOnlyCommand allows safe read-only commands and rejects all mutating/risky forms", () => {
        for (const cmd of [
            "git status",
            "git diff --stat",
            "git -C sub log -n 5",
            "git show HEAD:src/price.js",
            "git branch -a",
            "git branch --show-current",
            "git rev-parse HEAD",
            'rg "a->b" src/ | head -n 20',
            "grep -rn cost src/ 2>/dev/null | wc -l",
            "ls -la src",
            "cat src/price.js | tail -n 10",
            "cd src && ls && pwd",
            "plexer explore cost",
            "plexer read src/price.js:L1-L5",
            'plexer batch "read src/price.js ;; callers cost"',
            "plexer health --json",
            "plexer status",
            "which node",
            "sort src/price.js | uniq",
        ]) {
            assert.equal(isProvablyReadOnlyCommand(cmd), true, `expected read-only: ${cmd}`);
        }
        for (const cmd of [
            "echo hi > src/price.js",
            "rg cost src/ >> out.txt",
            "cat src/price.js | tee src/copy.js",
            "sed -i 's/a/b/' src/price.js",
            "python3 edit.py",
            'node -e \'require("fs").writeFileSync("x","y")\'',
            "sh -c 'rm src/price.js'",
            "bash script.sh",
            "rm src/price.js",
            "mv a b",
            "cp a b",
            "touch src/price.js",
            "git checkout main",
            "git reset --hard",
            "git apply patch.diff",
            "git stash pop",
            "git branch -D old",
            "git branch new-branch",
            "git diff --output=diff.txt",
            "git -c core.pager=sh log",
            "sort -o src/price.js src/price.js",
            "plexer patch src/price.js",
            "plexer health --fix",
            'plexer batch "patch src/price.js"',
            "plexer batch --stdin",
            "ls $(rm src/price.js)",
            "ls `rm src/price.js`",
            "ls src &",
            "true",
            "./custom-script",
        ]) {
            assert.equal(isProvablyReadOnlyCommand(cmd), false, `expected non-read-only: ${cmd}`);
        }
    });

    test("watchEpoch skips unchanged scans and detects edits immediately when epoch advances", async (t) => {
        const repo = await shop(t);
        let epoch = 10;
        registerWatchEpochProvider((absRoot) => (absRoot === repo.root ? { epoch, clean: true } : null));
        t.after(() => registerWatchEpochProvider(null));

        const sid = `watch-epoch-${Date.now()}`;
        const input = { tool_use_id: "u1", tool_input: { command: "npm test" } };
        noteCommand(repo.root, sid, input);
        // Epoch unchanged -> O(1) null without statting files.
        assert.equal(changesOfCommand(sid, input, repo.root), null);

        // Epoch advances after real edit -> detects changed file cleanly even with cleanAtStart.
        const input2 = { tool_use_id: "u2", tool_input: { command: "python3 edit.py" } };
        noteCommand(repo.root, sid, input2);
        writeFileSync(join(repo.root, "src/price.js"), PRICE.replace("function cost", "function total"));
        epoch += 1;
        const changes = changesOfCommand(sid, input2, repo.root);
        assert.ok(changes, "advanced watchEpoch must fall back to scan and report edit");
        assert.deepEqual(changes.changed, ["src/price.js"]);
    });
});
