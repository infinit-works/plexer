/**
 * Parallel Tree-sitter AST health analysis worker (`src/health/ast-worker.js`).
 */
import { parentPort, workerData } from "node:worker_threads";
import { checkLuauRobloxFile } from "./adapters/luau-roblox.js";
import { checkFileAstSlop, extractJsTsImportSpecifiers, parseAstSync } from "./ast-slop.js";
import { warmGrammars } from "../graph/grammars.js";
import { extractSubBlockShingles } from "./clones.js";
import { checkHollowTestsInFile } from "./integrity.js";
import { classifyZone } from "./store.js";

const JS_TS_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;

async function run() {
    const { items, repoRoot, robloxActive } = workerData;
    await warmGrammars(items.map((it) => it.relPath));
    parentPort.postMessage(
        items.map(({ relPath, content, h }) => {
            const z = classifyZone(relPath);
            const root = parseAstSync(relPath, content)?.root ?? null;
            const f = [],
                sb = [];
            let im = null;
            try {
                if (root && JS_TS_RE.test(relPath)) im = extractJsTsImportSpecifiers(root, content);
                f.push(
                    ...checkFileAstSlop(relPath, content, {
                        root,
                        graph: null,
                        repoRoot,
                        skipPhantomDeps: true,
                        fastGuard: false,
                    }),
                );
                if (root && z === "production")
                    sb.push(
                        ...extractSubBlockShingles(relPath, root, undefined, undefined, content).map((b) => ({
                            ...b,
                            hashes: Array.from(b.hashes),
                        })),
                    );
                else if (root && z === "test") f.push(...checkHollowTestsInFile(relPath, content, { root }));
                if (robloxActive) f.push(...checkLuauRobloxFile(relPath, content));
            } finally {
                root?._tree?.delete?.();
            }
            return { relPath, h, f, im, sb };
        }),
    );
}

run().catch((err) => parentPort.postMessage({ error: String(err?.stack || err) }));
