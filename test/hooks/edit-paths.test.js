import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { resolveEdit } from "../../src/hooks/engine/post-tool/before-text.js";
import { makeRepo } from "../helpers/hook-repo.js";

const PRICE = "const rate = 2, cur = 1;\nexport function cost(base) {\n    return base * rate * cur;\n}\n";
const BUYER =
    'import { cost } from "./price.js";\n\nexport function checkout(cart) {\n    return cost(cart.total);\n}\n';
const SHOP = { "src/price.js": PRICE, "src/buyer.js": BUYER };

const CLI = 'export function main(argv) {\n    return argv.includes("--strict-audit");\n}\n';
const CHECKER = {
    "scripts/check.js": CLI,
    "README.md": "# Checker\n\nRun `node scripts/check.js --strict-audit` first.\n",
};

const BROKEN = "⚠ contract break: cost is gone -> src/buyer.js:L1, src/buyer.js:L4";
const RENAME = "sed -i 's/function cost/function total/'";
const RENAME_BACK = "sed -i 's/function total/function cost/'";

/** Runs a command in the session's directory, then the hook. */
function shell(repo, command) {
    execFileSync("bash", ["-c", command], { cwd: repo.claude.cwd, stdio: "ignore" });
    return repo.postTool("Bash", { command }, { stdout: "", stderr: "", interrupted: false });
}

const stopReason = (repo) => JSON.parse(repo.stop() || "{}").reason ?? "";

describe("undoing a patch that has no position", () => {
    const undo = (afterText, oldText, newText) =>
        resolveEdit({
            repoRoot: "/nonexistent",
            rel: "a.js",
            afterText,
            chunks: [{ oldText, newText, startLine: 0 }],
        }).beforeText;

    test("a common new line in a large file costs little and proves nothing", () => {
        const entry = "    {\n        enabled: false,\n    },\n";
        const start = performance.now();
        assert.equal(undo(entry.repeat(30000), "enabled: true,", "enabled: false,"), null);
        assert.ok(performance.now() - start < 500);
    });

    test("the only place that leaves the old text unique is still found", () => {
        assert.equal(undo("a();\nb();\nc();\nb();\n", "b();\nc();", "c();"), "a();\nb();\nb();\nc();\nb();\n");
        assert.equal(undo("x = f(1, 2);\ny = f(1);\nz = g(1, 2);\n", "(1);", "(1, 2);"), null);
    });
});

describe("shell edits from a subfolder", () => {
    for (const [cwd, command] of [
        ["src", `${RENAME} price.js`],
        ["", `cd src && ${RENAME} price.js`],
        ["src", `cd .. && ${RENAME} src/price.js`],
    ]) {
        test(`\`${command}\` in ${cwd || "the root"} is checked`, async (t) => {
            const repo = await makeRepo(t, SHOP, { commit: true });
            repo.claude.cwd = join(repo.root, cwd);
            assert.equal(shell(repo, command), BROKEN);
            assert.match(stopReason(repo), /src\/buyer\.js:L1/);
        });
    }

    test("a command is checked when the host reports the directory it ended in", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        const command = `cd src && ${RENAME} price.js`;
        execFileSync("bash", ["-c", command], { cwd: repo.root });
        repo.claude.cwd = join(repo.root, "src");
        assert.equal(repo.postTool("Bash", { command }, {}), BROKEN);
    });

    for (const [command, start, end] of [
        [`${RENAME} src/price.js && cd packages/web && ls`, "", "packages/web"],
        [`cd .. && ${RENAME} src/price.js`, "src", ""],
        [`cd ../.. && ${RENAME} src/price.js`, "packages/web", ""],
        [`${RENAME} price.js && cd .. && ls`, "src", "src"],
        [`${RENAME} src/price.js && cd /tmp && ls`, "", ""],
        [`${RENAME} src/price.js; cd ..; ls`, "", ""],
        [`cd "$(git rev-parse --show-toplevel)" && ${RENAME} src/price.js`, "packages/web", ""],
        [`(cd src && ${RENAME} price.js)`, "", ""],
        [`(cd packages/web && ls) && ${RENAME} src/price.js`, "", ""],
        [`(cd packages && (cd web && ls); cd ../src && ${RENAME} price.js) | cat`, "", ""],
        [`{ cd src; ${RENAME} price.js; }`, "", ""],
        [`pushd src && ${RENAME} price.js; popd`, "", ""],
        [`pushd packages/web; popd; ${RENAME} src/price.js`, "", ""],
        [`bash -c "cd src && ${RENAME} price.js"`, "", ""],
        [`cd src && sh -lc "${RENAME} price.js"`, "", ""],
        [`# 1) rename the function\n${RENAME} src/price.js`, "", ""],
        [`cat > NOTES.md <<'EOF'\n1) rename cost to total\nEOF\n${RENAME} src/price.js`, "", ""],
        [`cat > rename.sh <<'EOF'\n${RENAME} src/price.js\nEOF\nbash rename.sh && rm rename.sh`, "", ""],
        [`case "$(uname)" in\n  Darwin) SED=gsed ;;\n  *) SED=sed ;;\nesac\n${RENAME} src/price.js`, "", ""],
        [`files=(\n  src/price.js\n)\n${RENAME} src/price.js`, "", ""],
        [`ls # step a)\n${RENAME} src/price.js`, "", ""],
        [`pushd src > /dev/null && ${RENAME} price.js && popd > /dev/null`, "", ""],
        [`cd src 2>/dev/null && ${RENAME} price.js`, "", ""],
        [`cd src && \\\n  ${RENAME} price.js`, "", ""],
        [`LC_ALL=C ${RENAME} src/price.js`, "", ""],
    ]) {
        test(`\`${command}\` run in ${start || "the root"} and reported in ${end || "the root"} is checked`, async (t) => {
            const repo = await makeRepo(
                t,
                { ...SHOP, "packages/web/src/price.js": "export const unrelated = 1;\n" },
                { commit: true },
            );
            execFileSync("bash", ["-c", command], { cwd: join(repo.root, start), stdio: "ignore" });
            repo.claude.cwd = join(repo.root, end);
            assert.equal(repo.postTool("Bash", { command }, {}), BROKEN);
            assert.match(stopReason(repo), /src\/buyer\.js:L1/);
        });
    }

    test("an edit is checked when the command goes on in a nested project", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        mkdirSync(join(repo.root, "nested/.git"), { recursive: true });
        assert.equal(shell(repo, `${RENAME} src/price.js && cd nested && ls`), BROKEN);
    });

    test("an edit through a symlink to the project is checked", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        const link = `${repo.root}-link`;
        symlinkSync(repo.root, link);
        t.after(() => rmSync(link));
        assert.equal(shell(repo, `cd ${link} && ${RENAME} src/price.js`), BROKEN);
    });

    test("an edit in a directory that is not known says nothing about this project", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        repo.edit("src/price.js", "function cost", "function total");
        repo.claude.prompt_id = "prompt-2";
        for (const cd of ['cd "$OTHER"', "cd $(mktemp -d)", "cd -", "cd"]) {
            assert.equal(repo.postTool("Bash", { command: `${cd} && ${RENAME} src/price.js` }, {}), "", cd);
        }
        assert.equal(repo.stop(), "");
    });

    test("a directory that a subshell or popd left does not count", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        repo.edit("src/price.js", "function cost", "function total");
        repo.claude.prompt_id = "prompt-2";
        for (const lead of ["(cd src)", "pushd src; popd", 'bash -c "cd src"', "cd /tmp; (cd -)", 'pushd "$OTHER"']) {
            assert.equal(repo.postTool("Bash", { command: `${lead}; ${RENAME} price.js` }, {}), "", lead);
        }
    });

    test("a script that is only written, or given to another script, edits nothing", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        repo.edit("src/price.js", "function cost", "function total");
        repo.claude.prompt_id = "prompt-2";
        const script = `if [ -n "$1" ]; then ${RENAME} src/price.js; fi`;
        for (const command of [
            `cat > scripts/bump.sh <<'EOF'\n#!/bin/bash\n${script}\nEOF`,
            `cat > NOTES.md <<EOF\n(${RENAME} src/price.js)\nEOF\nls`,
            `bash scripts/x.sh -c "${RENAME} src/price.js"`,
        ]) {
            assert.equal(repo.postTool("Bash", { command }, {}), "", command);
        }
    });

    test("a file of a nested project is not taken for the one at the same path here", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        const nested = await makeRepo(t, SHOP);
        execFileSync("cp", ["-r", nested.root, join(repo.root, "nested")]);
        writeFileSync(join(repo.root, "src/price.js"), PRICE.replace("cost", "total"));
        assert.equal(shell(repo, `cd nested && ${RENAME} src/price.js`), "");
    });
});

describe("a break that was reverted and made again", () => {
    const reverts = {
        "the opposite command": (repo) => shell(repo, `${RENAME_BACK} src/price.js`),
        "git checkout": (repo) => shell(repo, "git checkout src/price.js"),
        "an edit": (repo) => repo.edit("src/price.js", "function total", "function cost"),
        "something no hook saw": (repo) => writeFileSync(join(repo.root, "src/price.js"), PRICE),
    };
    for (const [name, revert] of Object.entries(reverts)) {
        test(`is reported again after ${name}`, async (t) => {
            const repo = await makeRepo(t, SHOP, { commit: true });
            assert.equal(shell(repo, `${RENAME} src/price.js`), BROKEN);
            revert(repo);
            repo.claude.prompt_id = "prompt-2";
            assert.equal(shell(repo, `${RENAME} src/price.js`), BROKEN);
        });
    }

    test("is reported again for a doc", async (t) => {
        const repo = await makeRepo(t, CHECKER, { commit: true });
        const stale = "⚠ stale: README.md:L3 still uses --strict-audit";
        assert.equal(repo.sed("scripts/check.js", "strict-audit", "strict-mode"), stale);
        assert.equal(repo.sed("scripts/check.js", "strict-mode", "strict-audit"), "");
        repo.claude.prompt_id = "prompt-2";
        assert.equal(repo.sed("scripts/check.js", "strict-audit", "strict-mode"), stale);
    });

    test("is not repeated by later commands of the same prompt", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        assert.equal(shell(repo, `${RENAME} src/price.js`), BROKEN);
        assert.doesNotMatch(shell(repo, "sed -i 's/base \\* 2/base * 3/' src/price.js"), /contract break/);
    });

    test("is not repeated when the host sends no prompt id", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        delete repo.claude.prompt_id;
        assert.equal(shell(repo, `${RENAME} src/price.js`), BROKEN);
        assert.doesNotMatch(shell(repo, "sed -i 's/base \\* 2/base * 3/' src/price.js"), /contract break/);
    });
});

test("a second new parameter is reported in the same prompt", async (t) => {
    const repo = await makeRepo(t, SHOP, { commit: true });
    assert.match(repo.sed("src/price.js", "cost(base)", "cost(base, rate)"), /cost needs `rate`/);
    repo.edit("src/buyer.js", "cost(cart.total)", "cost(cart.total, 2)");
    assert.match(repo.sed("src/price.js", "cost(base, rate)", "cost(base, rate, cur)"), /cost needs `cur`/);
});

describe("several edits of one signature in a turn", () => {
    const signatures = (repo, ...steps) =>
        steps.slice(1).forEach((next, i) => repo.edit("src/price.js", steps[i], next));

    test("a caller that is still broken is named at the end", async (t) => {
        const repo = await makeRepo(t, SHOP);
        signatures(repo, "cost(base)", "cost(base, rate)", "cost(base, rate, cur)", "cost(base, rate)");
        assert.match(stopReason(repo), /src\/buyer\.js:L4/);
    });

    test("a rename that is undone with a new parameter is named at the end", async (t) => {
        const repo = await makeRepo(t, SHOP);
        signatures(repo, "cost(base)", "total(base)", "cost(base, rate)");
        assert.match(stopReason(repo), /src\/buyer\.js:L4/);
    });

    test("a signature that is back to what it was costs nothing", async (t) => {
        const repo = await makeRepo(t, SHOP);
        signatures(repo, "cost(base)", "cost(base, rate)", "total(base)", "cost(base)");
        assert.equal(repo.stop(), "");
    });

    test("a rename that first leaves an error in the syntax is reported when that is gone", async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        assert.doesNotMatch(shell(repo, `${RENAME.slice(0, -1)}; s/^}$//' src/price.js`), /contract break/);
        assert.match(shell(repo, "sed -i 's/cur;$/cur; }/' src/price.js"), /cost is gone -> src\/buyer\.js/);
        assert.match(stopReason(repo), /src\/buyer\.js/);
    });

    test("a file that loads the module at run time is still named at the end", async (t) => {
        const repo = await makeRepo(t, {
            "src/price.js": PRICE,
            "src/load.js":
                'export async function run(cart) {\n    const { cost } = await import("./price.js");\n    return cost(cart.total);\n}\n',
        });
        signatures(repo, "cost(base)", "cost(base, rate)", "cost(base, rate, cur)", "cost(base, rate)");
        assert.match(stopReason(repo), /src\/load\.js:L3/);
    });
});

describe("what the messages say", () => {
    const issues = (repo) => stopReason(repo).split("\n").slice(1);

    test("the end-of-turn message has one plain line for each place", async (t) => {
        const repo = await makeRepo(t, { ...SHOP, "src/cart.js": BUYER });
        repo.edit("src/price.js", "function cost", "function total");
        assert.deepEqual(
            issues(repo).sort(),
            ["src/buyer.js:L1", "src/buyer.js:L4", "src/cart.js:L1", "src/cart.js:L4"].map(
                (place) => `${place} cost is gone (changed in src/price.js)`,
            ),
        );
    });

    test("a caller that is also a linked file is listed once", async (t) => {
        const repo = await makeRepo(t, {
            "scripts/check.js": PRICE,
            "scripts/buy.js":
                'import { cost } from "./check.js";\nconsole.log(cost(2));\nconst lazy = () => import("./check.js");\n',
        });
        repo.edit("scripts/check.js", "cost(base)", "cost(base, rate)");
        assert.deepEqual(issues(repo), ["scripts/buy.js:L2 cost needs `rate` (changed in scripts/check.js)"]);
    });

    test("a caller named in a break is not listed again below it", async (t) => {
        const repo = await makeRepo(t, SHOP);
        assert.equal(
            repo.edit("src/price.js", "export function cost(base)", "export function cost(base, rate)"),
            "⚠ contract break: cost needs `rate` -> src/buyer.js:L4",
        );
    });

    test("a caller that is not named in a break is still listed", async (t) => {
        const repo = await makeRepo(t, {
            ...SHOP,
            "src/cart.js": BUYER.replace("cost(cart.total)", "cost(cart.total, 1)"),
        });
        const note = repo.edit("src/price.js", "export function cost(base)", "export function cost(base, rate)");
        assert.match(note, /contract break: .*src\/buyer\.js:L4/);
        assert.match(note, /calls ← .*src\/cart\.js:L4/);
        assert.doesNotMatch(note, /← .*src\/buyer\.js/);
    });

    test("a missing argument is named at the end", async (t) => {
        const repo = await makeRepo(t, SHOP);
        repo.edit("src/price.js", "cost(base)", "cost(base, rate)");
        assert.deepEqual(issues(repo), ["src/buyer.js:L4 cost needs `rate` (changed in src/price.js)"]);
    });

    test("a caller whose break did not fit is still listed below", async (t) => {
        const names = ["aaa", "bbb", "ccc"];
        const code = names.map((name) => `export function ${name}(x) {\n    return x;\n}\n`).join("");
        const repo = await makeRepo(t, {
            "src/price.js": code,
            ...Object.fromEntries(
                names.map((name) => [
                    `src/${name.repeat(40)}.js`,
                    `import { ${name} } from "./price.js";\nexport const run = () => ${name}(1);\n`,
                ]),
            ),
        });
        const note = repo.edit(
            "src/price.js",
            code,
            code.replaceAll("(x)", "(x, y)").replaceAll("return x;", "return x * y;"),
        );
        assert.match(note, /contract break: bbb .*src\/(bbb)+\.js:L2/);
        assert.match(note, /calls ← .*src\/(ccc)+\.js:L2/);
        assert.doesNotMatch(note, /← .*src\/(bbb)+\.js/);
    });

    test("another call in a file named in a break is still listed", async (t) => {
        const code = `${PRICE}export function tax(base) {\n    return base;\n}\n`;
        const repo = await makeRepo(t, {
            "src/price.js": code,
            "src/buyer.js": `${BUYER.replace("{ cost }", "{ cost, tax }")}\nexport const show = (cart) => tax(cart.total);\n`,
        });
        const note = repo.edit(
            "src/price.js",
            code,
            code.replace("cost(base)", "cost(base, rate)").replace("tax(base)", "tax(base, rate = 5)"),
        );
        assert.match(note, /contract break: cost .*src\/buyer\.js:L4/);
        assert.match(note, /← show \(src\/buyer\.js:L7\)/);
    });

    for (const [names, cut] of [
        [["cost", "tax"], false],
        [["cost", "tax", "fee", "sum"], true],
    ]) {
        test(`the end-of-turn message for ${names.length} functions has whole lines and ${cut ? "counts the rest" : "lists all"}`, async (t) => {
            const code = names.map((name) => `export function ${name}(x) {\n    return x;\n}\n`).join("");
            const caller = `import { ${names.join(", ")} } from "../../../../price.js";\n${names.map((name) => `${name}(1);\n`).join("")}`;
            const repo = await makeRepo(t, {
                "src/price.js": code,
                ...Object.fromEntries(
                    ["orders", "invoices", "subscriptions"].map((dir) => [
                        `src/features/${dir}/components/checkout/summary-panel.js`,
                        caller,
                    ]),
                ),
            });
            repo.edit("src/price.js", code, code.replaceAll("(x)", "(x, y)").replaceAll("return x;", "return x * y;"));
            const lines = issues(repo),
                more = cut ? Number(/^(\d+) more$/.exec(lines.pop())?.[1]) : 0;
            assert.ok(lines.every((line) => line.endsWith(" needs `y` (changed in src/price.js)")));
            assert.equal(lines.length + more, names.length * 3);
        });
    }
});
