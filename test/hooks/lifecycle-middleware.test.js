import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
    formatWorkingSetAnchor,
    recordWorkingSetCheck,
    recordWorkingSetEdit,
} from "../../src/hooks/agy/working-set.js";
import { resetCompactSessionState } from "../../src/hooks/engine/prompt.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

describe("Long-Session Lifecycle Middleware: Working-Set Anchor, Turn-2+ Starvation, Terse Mode, & Rule Cap", () => {
    it("preserves Working-Set Anchor across compaction reset without emitting proactive /compact notices", () => {
        const agyState = { seenSpans: { "src/app.js": [[1, 50]] } };
        recordWorkingSetEdit(agyState, "src/app.js", "handleAuth");
        recordWorkingSetCheck(agyState, "npm test", 0);

        // Compaction preserves working-set anchor for instant resume and marks it ready
        resetCompactSessionState(null, null, agyState);
        assert.equal(agyState.postCompactWorkingSetReady, true);
        const anchor = formatWorkingSetAnchor(agyState);
        assert.match(anchor || "", /src\/app\.js/);
        assert.match(anchor || "", /handleAuth/);
        assert.match(anchor || "", /npm test/);
        assert.ok(Buffer.byteLength(anchor || "", "utf8") <= 550);
    });

    it("keeps rules/AGENTS.md strictly under the 1,200 byte static rule budget", () => {
        const bytes = Buffer.byteLength(readFileSync(join(REPO_ROOT, "rules", "AGENTS.md"), "utf8"), "utf8");
        assert.ok(bytes <= 1200, `rules/AGENTS.md exceeded 1,200 B budget: ${bytes} B`);
    });
});
