/**
 * Deterministic Zero-Token AST Structural Refactoring Engine (`src/edit/refactor.js`).
 *
 * Operations:
 *   - `change-signature <file:sym>`: add/remove/reorder/rename parameters & rewrite repo-wide call sites
 *   - `extract <file:Lx-Ly> <newName>`: extract lines into a helper function with dataflow params & return
 *   - `prune-dead`: iterative fixed-point removal of unreferenced private symbols & orphaned imports
 *   - `split-file <file>`: move selected/clustered symbols to a new module & rewrite repo-wide imports
 */
import { resolve } from "node:path";
import { tryRealpath } from "../util/fs.js";
import { contextDirFor } from "../util/paths.js";
import { OP_ALIASES } from "./refactor/shared.js";
import { runChangeSignature } from "./refactor/change-signature.js";
import { runExtract } from "./refactor/extract.js";
import { runPruneDead } from "./refactor/prune-dead.js";
import { runSplitFile } from "./refactor/split-file.js";
import { plural } from "../util/spans.js";

// ============================================================================
// Public Entrypoints
// ============================================================================

/**
 * Executes one of 4 deterministic structural refactorings (`change-signature`,
 * `extract`, `prune-dead`, `split-file`). Dry-run by default unless `opts.apply === true`.
 */
export async function runStructuralRefactor(rootDir, op, args = [], opts = {}) {
    const absRoot = resolve(rootDir || ".");
    const realRoot = tryRealpath(absRoot) ?? absRoot;

    // Allow `(rootDir, op, opts)` shorthand when no positional args are needed
    let posArgs = [];
    let mergedOpts = opts && typeof opts === "object" ? opts : {};
    if (Array.isArray(args)) {
        posArgs = args;
    } else if (typeof args === "string") {
        posArgs = [args];
    } else if (args && typeof args === "object") {
        mergedOpts = { ...args, ...mergedOpts };
    }

    const canonicalOp =
        OP_ALIASES.get(
            String(op || "")
                .trim()
                .toLowerCase(),
        ) ?? null;
    if (!canonicalOp) {
        return {
            ok: false,
            op: String(op || ""),
            applied: false,
            dryRun: !mergedOpts.apply,
            plannedEdits: [],
            warnings: [],
            error: `Unknown refactor operation "${op}". Expected one of: change-signature, extract, prune-dead, split-file.`,
        };
    }

    const ctxDir = contextDirFor(absRoot, mergedOpts.contextDir);

    if (canonicalOp === "change-signature") {
        return runChangeSignature(absRoot, realRoot, ctxDir, posArgs, mergedOpts);
    }
    if (canonicalOp === "extract") {
        return runExtract(absRoot, realRoot, ctxDir, posArgs, mergedOpts);
    }
    if (canonicalOp === "prune-dead") {
        return runPruneDead(absRoot, realRoot, ctxDir, mergedOpts);
    }
    return runSplitFile(absRoot, realRoot, ctxDir, posArgs, mergedOpts);
}

/**
 * Compact human & agent CLI formatter for `runStructuralRefactor` results.
 */
export function formatRefactorResult(res) {
    if (!res || typeof res !== "object") return "refactor: no result";
    const lines = [];
    const tag = res.dryRun ? "[dry-run] " : res.applied ? "[applied] " : "";
    if (!res.ok) {
        lines.push(`${tag}refactor ${res.op || ""}: FAILED — ${res.error || "unknown error"}`.trim());
        if (Array.isArray(res.syntaxFailures) && res.syntaxFailures.length > 0) {
            for (const sf of res.syntaxFailures) {
                lines.push(
                    `  syntax error: ${sf.file}:L${sf.firstErrorLine ?? 1}${sf.firstErrorSnippet ? ` ("${sf.firstErrorSnippet}")` : ""}`,
                );
            }
        }
    } else {
        lines.push(`${tag}${res.summary || `refactor ${res.op} succeeded`}`);
        const edits = Array.isArray(res.plannedEdits) ? res.plannedEdits : [];
        const showPreview = Boolean(res.dryRun) && edits.length > 0 && edits.length <= 8;
        for (const e of edits.slice(0, 20)) {
            lines.push(`  ${e.isNewFile ? "+" : "~"} ${e.file} (${e.diffSummary})`);
            if (showPreview && typeof e.before === "string" && typeof e.after === "string" && !e.isNewFile) {
                const bLines = e.before.split(/\r?\n/);
                const aLines = e.after.split(/\r?\n/);
                const maxLen = Math.max(bLines.length, aLines.length);
                let firstDiff = -1;
                for (let idx = 0; idx < maxLen; idx++) {
                    if (bLines[idx] !== aLines[idx]) {
                        firstDiff = idx;
                        break;
                    }
                }
                if (firstDiff >= 0 && aLines[firstDiff] !== undefined) {
                    const snippet = aLines[firstDiff].trim().slice(0, 96);
                    if (snippet) lines.push(`    L${firstDiff + 1}: ${snippet}`);
                }
            }
        }
        if (edits.length > 20) {
            lines.push(`  ... (+${plural(edits.length - 20, "more file")})`);
        }
    }
    if (Array.isArray(res.warnings) && res.warnings.length > 0) {
        lines.push("warnings:");
        for (const w of res.warnings.slice(0, 10)) lines.push(`  - ${w}`);
        if (res.warnings.length > 10) lines.push(`  - ... (+${res.warnings.length - 10} more)`);
    }
    if (res.testSummary) {
        lines.push(`tests: ${res.testSummary}`);
    }
    if (res.refreshWarning) {
        lines.push(`refresh warning: ${res.refreshWarning}`);
    }
    return lines.join("\n");
}
