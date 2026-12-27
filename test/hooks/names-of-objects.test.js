import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { runCli } from "../../src/cli/cli-main.js";
import { rewriteShellExplorationCommand } from "../../src/hooks/agy/shell-rewrite.js";
import { makeRepo } from "../helpers/hook-repo.js";

const { root } = await makeRepo(
    { after },
    { "src/a.js": "export class A {\n    constructor() {\n        this.a = 1;\n    }\n}\n" },
);

/** Every object has these properties, so a lookup by name must not find them. */
describe("words that every JavaScript object knows", () => {
    for (const word of ["constructor", "toString", "valueOf"]) {
        it(`searches for ${word}`, () => {
            const rewritten = rewriteShellExplorationCommand(`grep -rn ${word} src`, { repoRoot: root });
            assert.match(rewritten, new RegExp(`plexer.* grep .*${word}`));
            assert.equal(Boolean(rewriteShellExplorationCommand(`rg -t ${word} foo src`, { repoRoot: root })), false);
        });

        it(`${word} in a batch and as a setting`, async () => {
            const run = async (...args) => {
                let out = "";
                const write = (s) => (out += s);
                await runCli(["node", "plexer", ...args], {
                    isCaptured: true,
                    inDaemon: true,
                    cwd: root,
                    writeOut: write,
                    writeErr: write,
                    exit: () => {},
                });
                return out;
            };
            assert.doesNotMatch(await run("batch", `grep ${word} src`), /not iterable|TypeError/);
            assert.match(await run("config", word), /Unknown config key/);
        });
    }
});
