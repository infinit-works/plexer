/**
 * Shared Tree-sitter WASM AST syntax guard (`src/util/ast-guard.js`).
 *
 * Used by `plexer patch`, `plexer rename`, `PostToolUse` instant syntax feedback,
 * and `plexer health autofix` to verify edits do not introduce parse errors.
 */
import { extname } from 'node:path';
import { languageOf } from '../graph/extract.js';
import { genericLangOf, loadWasmLanguage, parseWasm } from '../graph/generic.js';
import { normalizeLuauForParse } from '../graph/luau/normalize.js';

const WARMED_LANGS = new Map();

export function wasmGrammarForFile(filePath) {
    const ext = extname(String(filePath || '')).toLowerCase();
    const depth = languageOf(filePath);
    if (depth) return depth;
    const gen = genericLangOf(filePath);
    if (gen?.wasm) return gen.wasm;
    if (ext === '.luau') return 'luau';
    if (ext === '.lua') return 'lua';
    return null;
}

export async function warmAstGuardGrammars(filePaths = []) {
    const needed = new Set();
    for (const f of filePaths) {
        const w = wasmGrammarForFile(f);
        if (w && !WARMED_LANGS.has(w)) needed.add(w);
    }
    if (needed.size === 0) return;
    await Promise.all(
        [...needed].map(async (w) => {
            try {
                const lang = await loadWasmLanguage(w);
                if (lang) WARMED_LANGS.set(w, lang);
            } catch { /* ignore missing grammar */ }
        }),
    );
}

function inspectTreeErrors(root) {
    let errorCount = 0;
    let firstErrorLine = null;
    let firstErrorSnippet = '';
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (node.type === 'ERROR' || node.isError || node.isMissing) {
            errorCount += 1;
            const ln = (node.startPosition?.row ?? 0) + 1;
            if (firstErrorLine === null || ln < firstErrorLine) {
                firstErrorLine = ln;
                firstErrorSnippet = String(node.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
            }
            continue;
        }
        const count = node.childCount || 0;
        for (let c = count - 1; c >= 0; c--) {
            stack.push(node.child(c));
        }
    }
    return { errorCount, firstErrorLine, firstErrorSnippet };
}

/**
 * Synchronous syntax error check using already-warmed WASM grammars (returns `null` if grammar not warmed).
 */
export function inspectSyntaxErrorsSync(filePath, sourceText) {
    const wasm = wasmGrammarForFile(filePath);
    if (!wasm) return null;
    const lang = WARMED_LANGS.get(wasm);
    if (!lang) return null;
    const parseInput = wasm === 'luau' ? normalizeLuauForParse(sourceText) : sourceText;
    const root = parseWasm(lang, parseInput);
    if (!root) return null;
    try {
        return inspectTreeErrors(root);
    } finally {
        root._tree?.delete?.();
    }
}

/**
 * Async syntax check that warms the file's WASM grammar on demand.
 */
export async function inspectSyntaxErrors(filePath, sourceText) {
    await warmAstGuardGrammars([filePath]);
    return inspectSyntaxErrorsSync(filePath, sourceText);
}

/**
 * Synchronous delta check using already-warmed WASM grammars.
 * Returns `null` when the grammar is not yet warmed or unavailable.
 */
export function checkSyntaxDeltaSync(filePath, beforeText, afterText) {
    const after = inspectSyntaxErrorsSync(filePath, afterText);
    if (!after) return null;
    if (after.errorCount === 0) {
        return { ok: true, checked: true, beforeErrors: 0, afterErrors: 0, delta: 0, firstErrorLine: null, firstErrorSnippet: '' };
    }
    const before = beforeText !== null && beforeText !== undefined
        ? inspectSyntaxErrorsSync(filePath, beforeText)
        : null;
    const beforeCount = before?.errorCount ?? 0;
    const delta = after.errorCount - beforeCount;
    return {
        ok: before !== null ? delta <= 0 : false,
        checked: true,
        beforeErrors: beforeCount,
        afterErrors: after.errorCount,
        delta,
        firstErrorLine: after.firstErrorLine,
        firstErrorSnippet: after.firstErrorSnippet,
    };
}

/**
 * Verify that editing `beforeText` -> `afterText` does not increase Tree-sitter parse errors.
 */
export async function checkSyntaxDelta(filePath, beforeText, afterText) {
    await warmAstGuardGrammars([filePath]);
    const after = inspectSyntaxErrorsSync(filePath, afterText);
    if (!after) {
        return { ok: true, checked: false, beforeErrors: 0, afterErrors: 0, delta: 0, firstErrorLine: null };
    }
    if (after.errorCount === 0) {
        return { ok: true, checked: true, beforeErrors: 0, afterErrors: 0, delta: 0, firstErrorLine: null };
    }
    const before = beforeText !== null && beforeText !== undefined
        ? inspectSyntaxErrorsSync(filePath, beforeText)
        : { errorCount: 0 };
    const beforeCount = before?.errorCount ?? 0;
    const delta = after.errorCount - beforeCount;
    return {
        ok: delta <= 0,
        checked: true,
        beforeErrors: beforeCount,
        afterErrors: after.errorCount,
        delta,
        firstErrorLine: after.firstErrorLine,
        firstErrorSnippet: after.firstErrorSnippet,
    };
}

/**
 * Parse identifier token byte/char ranges in `sourceText` using Tree-sitter WASM
 * (excludes comments and string literals automatically). Returns `null` if grammar unavailable.
 */
export async function findAstIdentifierRanges(filePath, sourceText, targetName) {
    await warmAstGuardGrammars([filePath]);
    const wasm = wasmGrammarForFile(filePath);
    const lang = wasm ? WARMED_LANGS.get(wasm) : null;
    if (!lang || !targetName) return null;
    const parseInput = wasm === 'luau' ? normalizeLuauForParse(sourceText) : sourceText;
    // If Luau normalization altered byte lengths, fall back to token scanner so byte offsets stay exact
    if (parseInput.length !== sourceText.length) return null;
    const root = parseWasm(lang, parseInput);
    if (!root) return null;
    const ranges = [];
    const IDENT_TYPES = new Set([
        'identifier',
        'property_identifier',
        'shorthand_property_identifier',
        'shorthand_property_identifier_pattern',
        'type_identifier',
        'field_identifier',
        'name',
        'constant',
        'simple_identifier',
    ]);
    try {
        const stack = [root];
        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) continue;
            if (IDENT_TYPES.has(node.type) && node.text === targetName) {
                ranges.push({
                    startIndex: node.startIndex,
                    endIndex: node.endIndex,
                    line: (node.startPosition?.row ?? 0) + 1,
                });
                continue;
            }
            const count = node.childCount || 0;
            for (let c = count - 1; c >= 0; c--) {
                stack.push(node.child(c));
            }
        }
    } finally {
        root._tree?.delete?.();
    }
    ranges.sort((a, b) => a.startIndex - b.startIndex);
    return ranges;
}
