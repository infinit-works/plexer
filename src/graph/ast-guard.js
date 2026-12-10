import { extname } from "node:path";
import { languageOf } from "./languages.js";
import { genericLangOf, loadWasmLanguage, parseWasm } from "./generic.js";
import { normalizeLuauForParse } from "./luau/normalize.js";

const WARMED_LANGS = new Map();
const IDENT_TYPES = new Set([
    "identifier", "property_identifier", "shorthand_property_identifier",
    "shorthand_property_identifier_pattern", "type_identifier", "field_identifier",
    "name", "constant", "simple_identifier",
]);

export const getWarmedWasmGrammar = (wasm) => (wasm ? (WARMED_LANGS.get(wasm) ?? null) : null);

export function wasmGrammarForFile(filePath) {
    const ext = extname(String(filePath || "")).toLowerCase();
    return languageOf(filePath) ?? genericLangOf(filePath)?.wasm ?? (ext === ".luau" ? "luau" : ext === ".lua" ? "lua" : null);
}

export async function warmAstGuardGrammars(filePaths = []) {
    const needed = [...new Set(filePaths.map(wasmGrammarForFile).filter((w) => w && !WARMED_LANGS.has(w)))];
    if (!needed.length) return;
    await Promise.all(needed.map(async (w) => {
        try { const lang = await loadWasmLanguage(w); if (lang) WARMED_LANGS.set(w, lang); } catch { /* ignore */ }
    }));
}

function inspectTreeErrors(root) {
    if (!root || (typeof root.hasError === "boolean" && !root.hasError)) {
        return { errorCount: 0, firstErrorLine: null, firstErrorSnippet: "" };
    }
    let errorCount = 0, firstErrorLine = null, firstErrorSnippet = "";
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        if (node.type === "ERROR" || node.isError || node.isMissing) {
            errorCount++;
            const ln = (node.startPosition?.row ?? 0) + 1;
            if (firstErrorLine === null || ln < firstErrorLine) {
                firstErrorLine = ln;
                firstErrorSnippet = String(node.text || "").replace(/\s+/g, " ").trim().slice(0, 60);
            }
            continue;
        }
        if (typeof node.hasError === "boolean" && !node.hasError) continue;
        for (let c = (node.childCount || 0) - 1; c >= 0; c--) {
            const ch = node.child(c);
            if (ch && (typeof ch.hasError !== "boolean" || ch.hasError || ch.isMissing || ch.isError || ch.type === "ERROR")) stack.push(ch);
        }
    }
    return { errorCount, firstErrorLine, firstErrorSnippet };
}

export function inspectSyntaxErrorsSync(filePath, sourceText) {
    const wasm = wasmGrammarForFile(filePath), lang = wasm ? WARMED_LANGS.get(wasm) : null;
    if (!lang) return null;
    const root = parseWasm(lang, wasm === "luau" ? normalizeLuauForParse(sourceText) : sourceText);
    if (!root) return null;
    try { return inspectTreeErrors(root); } finally { root._tree?.delete?.(); }
}

export async function inspectSyntaxErrors(filePath, sourceText) {
    await warmAstGuardGrammars([filePath]);
    return inspectSyntaxErrorsSync(filePath, sourceText);
}

export function checkSyntaxDeltaSync(filePath, beforeText, afterText) {
    const after = inspectSyntaxErrorsSync(filePath, afterText);
    if (!after) return null;
    if (after.errorCount === 0) return { ok: true, checked: true, beforeErrors: 0, afterErrors: 0, delta: 0, firstErrorLine: null, firstErrorSnippet: "" };
    const before = beforeText != null ? inspectSyntaxErrorsSync(filePath, beforeText) : null;
    const beforeErrors = before?.errorCount ?? 0, delta = after.errorCount - beforeErrors;
    return { ok: before !== null ? delta <= 0 : false, checked: true, beforeErrors, afterErrors: after.errorCount, delta, firstErrorLine: after.firstErrorLine, firstErrorSnippet: after.firstErrorSnippet };
}

export async function checkSyntaxDelta(filePath, beforeText, afterText) {
    await warmAstGuardGrammars([filePath]);
    return checkSyntaxDeltaSync(filePath, beforeText, afterText)
        ?? { ok: true, checked: false, beforeErrors: 0, afterErrors: 0, delta: 0, firstErrorLine: null };
}

export async function findAstIdentifierRanges(filePath, sourceText, targetName) {
    await warmAstGuardGrammars([filePath]);
    const wasm = wasmGrammarForFile(filePath), lang = wasm ? WARMED_LANGS.get(wasm) : null;
    if (!lang || !targetName) return null;
    const parseInput = wasm === "luau" ? normalizeLuauForParse(sourceText) : sourceText;
    if (parseInput.length !== sourceText.length) return null;
    const root = parseWasm(lang, parseInput);
    if (!root) return null;
    const ranges = [];
    try {
        const stack = [root];
        while (stack.length) {
            const node = stack.pop();
            if (!node) continue;
            if (IDENT_TYPES.has(node.type) && node.text === targetName) {
                ranges.push({ startIndex: node.startIndex, endIndex: node.endIndex, line: (node.startPosition?.row ?? 0) + 1 });
                continue;
            }
            for (let c = (node.childCount || 0) - 1; c >= 0; c--) stack.push(node.child(c));
        }
    } finally { root._tree?.delete?.(); }
    return ranges.sort((a, b) => a.startIndex - b.startIndex);
}
