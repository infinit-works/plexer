/** What health learns from one file alone. The result can be stored and sent between threads. */
import { checkLuauRobloxFile } from "./adapters/luau-roblox.js";
import { checkFileAstSlop, parseAstSync } from "./ast-slop.js";
import { extractJsTsImportSpecifiers } from "./ast-cursor.js";
import { extractSubBlockShingles } from "./clones.js";
import { checkHollowTestsInFile } from "./integrity.js";
import { classifyZone } from "./store.js";

const JS_TS_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;

/**
 * @returns {{ h: string, f: object[], im: ?object[], sb: object[] }} The hash of the content, findings, imports and
 * blocks to compare.
 */
export function analyzeFile(repoRoot, { relPath, content, h }, robloxActive) {
    const zone = classifyZone(relPath);
    const root = parseAstSync(relPath, content)?.root ?? null;
    try {
        const im = root && JS_TS_RE.test(relPath) ? extractJsTsImportSpecifiers(root, content) : null;
        const f = checkFileAstSlop(relPath, content, {
            root,
            graph: null,
            repoRoot,
            skipPhantomDeps: true,
            fastGuard: false,
        });
        const blocks =
            root && zone === "production" ? extractSubBlockShingles(relPath, root, undefined, undefined, content) : [];
        if (root && zone === "test") f.push(...checkHollowTestsInFile(relPath, content, { root }));
        if (robloxActive) f.push(...checkLuauRobloxFile(relPath, content));
        return { h, f, im, sb: blocks.map((block) => ({ ...block, hashes: Array.from(block.hashes) })) };
    } finally {
        root?._tree?.delete?.();
    }
}
