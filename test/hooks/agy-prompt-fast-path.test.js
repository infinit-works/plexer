import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { normalizePromptKey } from "../../src/hooks/agy-transcript.js";
import { contentHash } from "../../src/util/id.js";
import { emptyAgySession } from "../../src/util/session.js";

function makeTempRepo(prefix) {
    const dir = join(tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fast-path-demo", type: "module" }));
    writeFileSync(join(dir, "src", "app.js"), "export function runApp(x) {\n  return x + 1;\n}\n");
    return dir;
}

describe("agy-prompt mid-turn PreInvocation fast path", () => {
    it("skips redundant !hasIndex/isIndexable disk checks when workspaceIndexedDirs already confirmed active dirs", async () => {
        const repo = makeTempRepo("plexer-agy-fast");
        try {
            await buildGraph(repo, { quiet: true });
            const sid = "agy-fast-midturn";
            const store = new Map();
            const prompt = "Update runApp in src/app.js";

            // Turn 0 populates lastProcessedPrompt and workspaceIndexedDirs realistically.
            await handleAgyPreInvocation(
                { conversationId: sid, cwd: repo, workspacePaths: [repo], prompt },
                { captureStdout: true, sessionStore: store },
            );
            assert.deepEqual(store.get(sid)?.workspaceIndexedDirs, [resolve(repo)]);

            // Remove plexer/ on disk while workspaceIndexedDirs still confirms repo is indexed:
            // mid-turn fast path must trust workspaceIndexedDirs and return {} without rebuilding.
            rmSync(join(repo, "plexer"), { recursive: true, force: true });
            let refreshCalls = 0;
            const out = await handleAgyPreInvocation(
                {
                    conversationId: sid,
                    cwd: repo,
                    workspacePaths: [repo],
                    prompt,
                },
                {
                    captureStdout: true,
                    sessionStore: store,
                    coldBuild: async () => {
                        refreshCalls++;
                        return { refreshed: true };
                    },
                },
            );
            assert.equal(out.trim(), "{}");
            assert.equal(refreshCalls, 0, "mid-turn PreInvocation must skip disk index check for confirmed dirs");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("still triggers needsBuild on mid-turn PreInvocation for an unconfirmed indexable workspace dir", async () => {
        const repoA = makeTempRepo("plexer-agy-fast-a");
        const repoB = makeTempRepo("plexer-agy-fast-b");
        try {
            await buildGraph(repoA, { quiet: true });
            mkdirSync(join(repoB, ".git"), { recursive: true });
            const sid = "agy-fast-unconfirmed";
            const store = new Map();
            const prompt = "Inspect both repos";
            const state = emptyAgySession();
            state.lastUserPrompt = prompt;
            state.lastProcessedPrompt = `sha256:${contentHash(normalizePromptKey(prompt))}`;
            // Only repoA is confirmed; repoB is indexable (.git) and unindexed.
            state.workspaceIndexedDirs = [resolve(repoA)];
            store.set(sid, state);

            let coldBuildCount = 0;
            await handleAgyPreInvocation(
                {
                    conversationId: sid,
                    cwd: repoA,
                    workspacePaths: [repoA, repoB],
                    prompt,
                },
                {
                    captureStdout: true,
                    sessionStore: store,
                    coldBuild: async () => {
                        coldBuildCount++;
                        return { refreshed: false };
                    },
                },
            );
            assert.equal(coldBuildCount, 1, "unconfirmed indexable workspace dir must still trigger needsBuild");
        } finally {
            rmSync(repoA, { recursive: true, force: true });
            rmSync(repoB, { recursive: true, force: true });
        }
    });
});
