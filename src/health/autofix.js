/** Fixes for findings that can be repaired without changing what the code does. */
import { accessSync, constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkSyntaxDeltaSync } from "../graph/ast-guard.js";
import { formatImpactTestResult, runImpactTests } from "../test-runner/impact-test.js";
import { tryRealpath, writeFileAtomic } from "../util/fs.js";
import { resolveSafeRepoFile } from "../util/spans.js";
import { isRobloxAdapterActive, LUAU_ROBLOX_FIXERS } from "./adapters/luau-roblox.js";
import {
    BLOCK_TYPES,
    COMMENT_TYPES,
    getExecutableStatements,
    TERMINATOR_TYPES,
    extractCommentOnlyLines,
} from "./ast-cursor.js";
import { normalizeAstNodeText, parseAstSync } from "./ast-slop.js";
import { warmGrammars } from "../graph/grammars.js";
import { classifyZone, normPath } from "./store.js";

const DEBUG_FIX_CALLEE_RE = /^console\.(?:log|debug|trace)$/;
const SAFE_STMT_CONTAINERS = new Set([
    "statement_block",
    "program",
    "switch_case",
    "switch_default",
    "block",
    "module",
]);
const HOISTED_OR_TYPE_DECL_TYPES = new Set([
    "function_declaration",
    "generator_function_declaration",
    "type_alias_declaration",
    "interface_declaration",
]);
const PURE_CONDITION_TYPES = new Set([
    "parenthesized_expression",
    "identifier",
    "property_identifier",
    "private_property_identifier",
    "this",
    "super",
    "number",
    "integer",
    "float",
    "string",
    "string_fragment",
    "escape_sequence",
    "true",
    "false",
    "null",
    "undefined",
    "none",
    "regex",
    "regex_pattern",
    "regex_flags",
    "unary_expression",
    "not_operator",
    "binary_expression",
    "comparison_operator",
    "boolean_operator",
]);
const SIDE_EFFECT_EXPR_TYPES = new Set([
    "call_expression",
    "new_expression",
    "await_expression",
    "yield_expression",
    "assignment_expression",
    "augmented_assignment_expression",
    "update_expression",
    "delete_expression",
    "member_expression",
    "subscript_expression",
    "optional_chain",
]);
const PURE_INIT_LITERAL_TYPES = new Set([
    "number",
    "integer",
    "float",
    "string",
    "string_fragment",
    "escape_sequence",
    "true",
    "false",
    "null",
    "undefined",
    "none",
    "regex",
    "regex_pattern",
    "regex_flags",
    "identifier",
    "arrow_function",
    "function_expression",
    "function",
    "generator_function",
]);
const PURE_UNARY_OPS = new Set(["!", "typeof", "+", "-", "~", "void"]);
const TEST_ONLY_RE = /(?<![.\w$])(describe|it|test|suite|context)\.only(?=\s*\()/g;
const STRING_NODE_TYPES = new Set(["string", "string_fragment", "template_string", "template_chars"]);

export const BUILTIN_FIXERS = Object.freeze([
    {
        id: "debug-logs",
        rule: "debug_log",
        description: "Remove standalone console.log/console.debug/debugger statements",
    },
    { id: "unused-imports", rule: "unused_import", description: "Remove unused ES import specifiers or declarations" },
    {
        id: "dead-exports",
        rule: "over_exported",
        description: "Strip `export` from symbols used only inside their own file",
    },
    { id: "commented-code", rule: "commented_code", description: "Remove >=4-line commented-out code blocks" },
    {
        id: "unreachable-code",
        rule: "unreachable_code",
        description: "Remove non-hoisted unreachable statements after terminators",
    },
    {
        id: "identical-branch",
        rule: "identical_branch",
        rules: ["identical_branch", "identical_branches"],
        aliases: ["identical-branches"],
        description: "Simplify pure-condition if/else statements with identical branches",
    },
    {
        id: "dead-private-symbol",
        rule: "dead_private_symbol",
        rules: ["dead_private_symbol", "dead_symbol"],
        aliases: ["dead-symbol"],
        description: "Remove unexported top-level functions or bindings with zero references",
    },
    { id: "test-only", rule: "test_only", description: "Strip .only() focus modifiers in test files" },
]);

function computeLineOffsets(content) {
    const offsets = [0];
    for (let i = 0; i < content.length; i++) if (content[i] === "\n") offsets.push(i + 1);
    offsets.push(content.length);
    return offsets;
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fixerMatchesRule(fixer, rule) {
    if (!rule) return true;
    return (
        fixer.id === rule ||
        fixer.rule === rule ||
        (Array.isArray(fixer.rules) && fixer.rules.includes(rule)) ||
        (Array.isArray(fixer.aliases) && fixer.aliases.includes(rule))
    );
}

function applyByteEdits(content, edits) {
    if (edits.length === 0) return { content, appliedCount: 0 };
    let out = content,
        lastStart = Infinity,
        appliedCount = 0;
    for (const e of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
        if (e.end > lastStart) continue;
        out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
        lastStart = e.start;
        appliedCount++;
    }
    return { content: out, appliedCount };
}

export function expandLineRemoval(content, startIdx, endIdx) {
    let s = startIdx,
        e = endIdx;
    while (s > 0 && (content[s - 1] === " " || content[s - 1] === "\t")) s--;
    if (s > 0 && content[s - 1] !== "\n") return { start: startIdx, end: endIdx };
    while (e < content.length && (content[e] === " " || content[e] === "\t" || content[e] === ";")) e++;
    // Preserve leading indentation and any trailing same-line code/comments (and never eat leading JSDoc blocks).
    if (e < content.length && content[e] !== "\r" && content[e] !== "\n") {
        return { start: startIdx, end: endIdx };
    }
    if (content[e] === "\r") e++;
    if (content[e] === "\n") e++;
    return { start: s, end: e };
}

function subtreeHasSideEffect(node) {
    if (!node) return false;
    const stack = [node];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || COMMENT_TYPES.has(cur.type)) continue;
        if (cur.hasError || SIDE_EFFECT_EXPR_TYPES.has(cur.type)) return true;
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
    }
    return false;
}

function isPureInitializer(node) {
    if (!node || node.hasError) return false;
    if (PURE_INIT_LITERAL_TYPES.has(node.type)) return true;
    if (
        node.type === "parenthesized_expression" ||
        node.type === "unary_expression" ||
        node.type === "binary_expression"
    ) {
        if (node.type === "unary_expression" && !PURE_UNARY_OPS.has(node.childForFieldName?.("operator")?.text ?? ""))
            return false;
        for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
            const ch = node.namedChild(i);
            if (ch && !COMMENT_TYPES.has(ch.type) && !isPureInitializer(ch)) return false;
        }
        return true;
    }
    if (node.type === "template_string") {
        for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
            const ch = node.namedChild(i);
            if (
                !ch ||
                COMMENT_TYPES.has(ch.type) ||
                ch.type === "string_fragment" ||
                ch.type === "template_chars" ||
                ch.type === "escape_sequence"
            )
                continue;
            if (ch.type === "template_substitution") {
                for (let j = 0, m = ch.namedChildCount || 0; j < m; j++) {
                    if (!isPureInitializer(ch.namedChild(j))) return false;
                }
                continue;
            }
            return false;
        }
        return true;
    }
    if (node.type === "array") {
        for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
            const ch = node.namedChild(i);
            if (ch && !COMMENT_TYPES.has(ch.type) && !isPureInitializer(ch)) return false;
        }
        return true;
    }
    if (node.type === "object") {
        for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
            const ch = node.namedChild(i);
            if (!ch || COMMENT_TYPES.has(ch.type)) continue;
            if (ch.type === "pair") {
                const k = ch.childForFieldName?.("key");
                const v = ch.childForFieldName?.("value");
                if (k?.type === "computed_property_name" && !isPureInitializer(k.namedChild(0))) return false;
                if (!isPureInitializer(v)) return false;
            } else if (ch.type === "shorthand_property_identifier") {
                continue;
            } else {
                return false;
            }
        }
        return true;
    }
    return false;
}

function collectDebugLogEdits(root, content, targetFindings) {
    const targetLines = new Set(targetFindings.map((f) => f.line));
    const edits = [],
        stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (targetLines.has((node.startPosition?.row ?? 0) + 1)) {
            const callExpr = node.type === "expression_statement" ? node.namedChild(0) : null;
            const isDebugCall =
                callExpr?.type === "call_expression" &&
                DEBUG_FIX_CALLEE_RE.test(callExpr.childForFieldName?.("function")?.text?.trim() ?? "");
            const isDebugStmt =
                node.type === "debugger_statement" ||
                (isDebugCall && !subtreeHasSideEffect(callExpr.childForFieldName?.("arguments")));
            if (isDebugStmt) {
                if (SAFE_STMT_CONTAINERS.has(node.parent?.type))
                    edits.push({ ...expandLineRemoval(content, node.startIndex, node.endIndex), replacement: "" });
                continue;
            }
        }
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
    }
    return edits;
}

function collectUnusedImportEdits(root, content, targetFindings) {
    const unusedNames = new Set(targetFindings.map((f) => f.symbol).filter(Boolean));
    const edits = [];
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const node = root.namedChild(i);
        if (node?.type !== "import_statement") continue;
        let clause = null;
        for (let j = 0, m = node.namedChildCount || 0; j < m; j++)
            if (node.namedChild(j)?.type === "import_clause") {
                clause = node.namedChild(j);
                break;
            }
        if (!clause) continue;
        const namedSpecs = [];
        let defaultId = null,
            namespaceNode = null;
        const walk = (x, depth = 0) => {
            if (!x) return;
            if (x.type === "identifier" && depth === 1) defaultId = x;
            else if (x.type === "namespace_import") namespaceNode = x;
            else if (x.type === "import_specifier")
                namedSpecs.push({
                    node: x,
                    local:
                        (x.childForFieldName?.("alias") ?? x.childForFieldName?.("name") ?? x.namedChild(0))?.text ??
                        "",
                });
            else for (let k = 0, c = x.namedChildCount || 0; k < c; k++) walk(x.namedChild(k), depth + 1);
        };
        walk(clause, 0);
        const defUnused = defaultId ? unusedNames.has(defaultId.text) : true;
        const nsUnused = namespaceNode
            ? unusedNames.has(namespaceNode.namedChild(namespaceNode.namedChildCount - 1)?.text)
            : true;
        const kept = namedSpecs.filter((s) => !unusedNames.has(s.local));
        if (!((defaultId && defUnused) || (namespaceNode && nsUnused) || kept.length < namedSpecs.length)) continue;
        if (defUnused && nsUnused && kept.length === 0) {
            edits.push({ ...expandLineRemoval(content, node.startIndex, node.endIndex), replacement: "" });
            continue;
        }
        const parts = [];
        if (defaultId && !defUnused) parts.push(defaultId.text);
        if (namespaceNode && !nsUnused) parts.push(namespaceNode.text);
        if (kept.length > 0) parts.push(`{ ${kept.map((s) => s.node.text).join(", ")} }`);
        // Edit only the import_clause range so `import type`, quotes, semicolons, and `with { type: "json" }`
        // attributes stay intact.
        edits.push({ start: clause.startIndex, end: clause.endIndex, replacement: parts.join(", ") });
    }
    return edits;
}

function collectDeadExportEdits(root, content, targetFindings) {
    const targetLines = new Set(targetFindings.map((f) => f.line));
    const targetSyms = new Set(targetFindings.map((f) => f.symbol).filter(Boolean));
    const edits = [];
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const node = root.namedChild(i);
        const decl = node?.type === "export_statement" ? node.childForFieldName?.("declaration") : null;
        if (!decl) continue;
        const isVar = decl.type === "lexical_declaration" || decl.type === "variable_declaration";
        if (isVar && (decl.namedChildCount !== 1 || decl.namedChild(0)?.type !== "variable_declarator")) continue;
        const declName =
            decl.childForFieldName?.("name")?.text ??
            (isVar ? decl.namedChild(0)?.childForFieldName?.("name")?.text : null) ??
            null;
        if (!targetLines.has((node.startPosition?.row ?? 0) + 1) && !(declName && targetSyms.has(declName))) continue;
        if (/^export\s+$/.test(content.slice(node.startIndex, decl.startIndex))) {
            edits.push({ start: node.startIndex, end: decl.startIndex, replacement: "" });
        }
    }
    return edits;
}

function collectCommentedCodeEdits(root, content, targetFindings) {
    if (targetFindings.length === 0 || !root) return [];
    const astCommentLines = extractCommentOnlyLines(root, content.split(/\r?\n/));
    const lineOffsets = computeLineOffsets(content);
    const edits = [];
    for (const f of targetFindings) {
        const s = Math.max(1, f.line),
            e = Math.min(lineOffsets.length - 1, Math.max(s, f.endLine ?? s));
        let ok = true;
        for (let ln = s; ln <= e; ln++)
            if (!astCommentLines.has(ln)) {
                ok = false;
                break;
            }
        if (!ok) continue;
        const start = lineOffsets[s - 1],
            end = lineOffsets[e];
        if (start !== undefined && end !== undefined && end > start) edits.push({ start, end, replacement: "" });
    }
    return edits;
}

function findingTargetsSpan(targetFindings, startLine, endLine) {
    return targetFindings.some((f) => {
        const fl = f.line;
        const fe = f.endLine ?? fl;
        return fl === startLine || (startLine >= fl && endLine <= fe);
    });
}

function collectUnreachableInBlock(blockNode, content, targetFindings, edits) {
    let skipSpans = null;
    let seenTerminator = false;
    for (const stmt of getExecutableStatements(blockNode)) {
        if (!seenTerminator) {
            if (TERMINATOR_TYPES.has(stmt.type)) seenTerminator = true;
            continue;
        }
        if (HOISTED_OR_TYPE_DECL_TYPES.has(stmt.type)) continue;
        const s = (stmt.startPosition?.row ?? 0) + 1;
        const e = (stmt.endPosition?.row ?? s - 1) + 1;
        if (!findingTargetsSpan(targetFindings, s, e)) continue;
        edits.push({ ...expandLineRemoval(content, stmt.startIndex, stmt.endIndex), replacement: "" });
        if (!skipSpans) skipSpans = new Set();
        skipSpans.add(`${stmt.startIndex}:${stmt.endIndex}`);
    }
    return skipSpans;
}

function collectUnreachableCodeEdits(root, content, targetFindings) {
    if (targetFindings.length === 0) return [];
    const edits = [];
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        const skipSpans = BLOCK_TYPES.has(node.type)
            ? collectUnreachableInBlock(node, content, targetFindings, edits)
            : null;
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) {
            const ch = node.namedChild(i);
            if (ch && !(skipSpans && skipSpans.has(`${ch.startIndex}:${ch.endIndex}`))) stack.push(ch);
        }
    }
    return edits;
}

function isPureConditionExpr(node) {
    if (!node || node.hasError || !PURE_CONDITION_TYPES.has(node.type)) return false;
    if (node.type === "unary_expression") {
        const op = node.childForFieldName?.("operator")?.text ?? "";
        if (!PURE_UNARY_OPS.has(op)) return false;
    }
    for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
        const ch = node.namedChild(i);
        if (ch && COMMENT_TYPES.has(ch.type)) continue;
        if (!isPureConditionExpr(ch)) return false;
    }
    return true;
}

function formatIdenticalBranchReplacement(ifNode, consNode, content) {
    const raw = content.slice(consNode.startIndex, consNode.endIndex);
    if (consNode.type !== "block" && consNode.type !== "statement_block") return raw;
    const ifCol = ifNode.startPosition?.column ?? 0;
    const consCol = consNode.startPosition?.column ?? ifCol;
    const dedent = Math.max(0, consCol - ifCol);
    if (dedent === 0) return raw;
    const lines = raw.split("\n");
    for (let i = 1; i < lines.length; i++) {
        let trim = 0;
        while (trim < dedent && trim < lines[i].length && (lines[i][trim] === " " || lines[i][trim] === "\t")) trim++;
        lines[i] = lines[i].slice(trim);
    }
    return lines.join("\n");
}

function collectIdenticalBranchEdits(root, content, targetFindings) {
    if (targetFindings.length === 0) return [];
    const targetLines = new Set(targetFindings.map((f) => f.line));
    const edits = [];
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (node.type === "if_statement" && targetLines.has((node.startPosition?.row ?? 0) + 1)) {
            const cond = node.childForFieldName?.("condition");
            const cons = node.childForFieldName?.("consequence");
            const altClause = node.childForFieldName?.("alternative");
            const alt =
                altClause?.type === "else_clause" && altClause.namedChildCount === 1 ? altClause.namedChild(0) : null;
            if (cond && cons && alt && alt.type !== "if_statement" && isPureConditionExpr(cond)) {
                const normA = normalizeAstNodeText(cons, content);
                if (normA.length > 0 && normA === normalizeAstNodeText(alt, content)) {
                    edits.push({
                        start: node.startIndex,
                        end: node.endIndex,
                        replacement: formatIdenticalBranchReplacement(node, cons, content),
                    });
                    continue;
                }
            }
        }
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
    }
    return edits;
}

function extractTopLevelPrivateDeclName(node) {
    if (!node) return null;
    if (node.type === "function_declaration" || node.type === "generator_function_declaration") {
        const nameNode = node.childForFieldName?.("name");
        return nameNode?.type === "identifier" ? nameNode.text : null;
    }
    if (
        node.type === "lexical_declaration" &&
        node.namedChildCount === 1 &&
        node.namedChild(0)?.type === "variable_declarator"
    ) {
        const declarator = node.namedChild(0);
        const initNode = declarator.childForFieldName?.("value");
        if (!isPureInitializer(initNode)) return null;
        const nameNode = declarator.childForFieldName?.("name");
        return nameNode?.type === "identifier" ? nameNode.text : null;
    }
    return null;
}

function collectDeadPrivateSymbolEdits(root, content, targetFindings) {
    if (targetFindings.length === 0) return [];
    const edits = [];
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const node = root.namedChild(i);
        const declName = extractTopLevelPrivateDeclName(node);
        if (!declName || !/^[A-Za-z_$][\w$]*$/.test(declName)) continue;

        const startLine = (node.startPosition?.row ?? 0) + 1;
        if (!targetFindings.some((f) => (f.symbol ? f.symbol === declName : f.line === startLine))) continue;

        const outsideText = `${content.slice(0, node.startIndex)}\n${content.slice(node.endIndex)}`;
        const refRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(declName)}(?![A-Za-z0-9_$])`);
        if (refRe.test(outsideText)) continue;

        edits.push({ ...expandLineRemoval(content, node.startIndex, node.endIndex), replacement: "" });
    }
    return edits;
}

function collectTestOnlyEdits(root, content, targetFindings, relFile = "") {
    if (targetFindings.length === 0 || classifyZone(relFile) !== "test") return [];
    const lineOffsets = computeLineOffsets(content);
    const maxLine = lineOffsets.length - 1;
    const targetLines = new Set();
    for (const f of targetFindings) {
        const s = Math.max(1, f.line);
        const e = Math.min(maxLine, Math.max(s, f.endLine ?? s));
        for (let ln = s; ln <= e; ln++) targetLines.add(ln);
    }
    const edits = [];
    for (const ln of targetLines) {
        const lineStart = lineOffsets[ln - 1];
        const lineEnd = lineOffsets[ln];
        if (lineStart === undefined || lineEnd === undefined || lineEnd <= lineStart) continue;
        const lineText = content.slice(lineStart, lineEnd);
        for (const m of lineText.matchAll(TEST_ONLY_RE)) {
            const absStart = lineStart + m.index;
            const absEnd = absStart + m[0].length;
            if (root?.descendantForIndex) {
                const desc = root.descendantForIndex(absStart, absEnd);
                if (desc && (COMMENT_TYPES.has(desc.type) || STRING_NODE_TYPES.has(desc.type))) continue;
            }
            edits.push({ start: absStart, end: absEnd, replacement: m[1] });
        }
    }
    return edits;
}

const BUILTIN_COLLECTORS = [
    ["debug-logs", new Set(["debug_log"]), true, collectDebugLogEdits],
    ["unused-imports", new Set(["unused_import"]), true, collectUnusedImportEdits],
    ["dead-exports", new Set(["over_exported"]), true, collectDeadExportEdits],
    ["commented-code", new Set(["commented_code"]), false, collectCommentedCodeEdits],
    ["unreachable-code", new Set(["unreachable_code"]), true, collectUnreachableCodeEdits],
    ["identical-branch", new Set(["identical_branch", "identical_branches"]), true, collectIdenticalBranchEdits],
    ["dead-private-symbol", new Set(["dead_private_symbol", "dead_symbol"]), true, collectDeadPrivateSymbolEdits],
    ["test-only", new Set(["test_only"]), false, collectTestOnlyEdits],
];

export function listAvailableFixers(repoRoot) {
    const list = [...BUILTIN_FIXERS];
    if (isRobloxAdapterActive(repoRoot)) {
        for (const af of LUAU_ROBLOX_FIXERS)
            list.push({ id: af.id, rule: af.rule ?? af.id, description: af.description, adapter: "roblox-luau" });
    }
    return list;
}

function restoreOriginalFiles(entries) {
    const restoreErrors = [];
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        try {
            writeFileAtomic(entry.realFile, entry.originalBytes);
        } catch (err) {
            restoreErrors.push({ file: entry.relFile, error: err instanceof Error ? err.message : String(err) });
        }
    }
    return restoreErrors;
}

function collectSameLineByteEdits(before, after) {
    const beforeLines = before.split("\n");
    const afterLines = after.split("\n");
    if (beforeLines.length !== afterLines.length) return null;
    const edits = [];
    let offset = 0;
    for (let i = 0; i < beforeLines.length; i++) {
        const b = beforeLines[i],
            a = afterLines[i];
        if (b !== a) edits.push({ start: offset, end: offset + b.length, replacement: a });
        offset += b.length + 1;
    }
    return edits;
}

function remapTargetLinesAfterEdits(content, byteEdits, targetFindings) {
    const lineOffsets = computeLineOffsets(content);
    const applied = [...byteEdits].sort((a, b) => a.start - b.start);
    const shiftForLine = (ln) => {
        const pos = lineOffsets[Math.max(0, Math.min(lineOffsets.length - 1, ln - 1))] ?? 0;
        let deltaLines = 0;
        for (const e of applied) {
            if (e.end > pos) break;
            let removed = 0,
                added = 0;
            for (let k = e.start; k < e.end; k++) if (content[k] === "\n") removed++;
            for (let k = 0; k < e.replacement.length; k++) if (e.replacement[k] === "\n") added++;
            deltaLines += added - removed;
        }
        return Math.max(1, ln + deltaLines);
    };
    return targetFindings.map((f) => ({
        ...f,
        line: shiftForLine(f.line),
        endLine: f.endLine != null ? shiftForLine(f.endLine) : undefined,
    }));
}

function stageFileFix(absRoot, realRoot, relFile, fileFindings, selectedIds, adapterFixers) {
    const safe = resolveSafeRepoFile(absRoot, realRoot, relFile, { allowDot: true, noSymlinks: true });
    if (!safe || !existsSync(safe.realFile)) return null;
    let originalBytes;
    try {
        originalBytes = readFileSync(safe.realFile);
    } catch {
        return null;
    }
    const before = originalBytes.toString("utf8");
    const appliedRules = [],
        allByteEdits = [],
        warnings = [];
    const root = parseAstSync(relFile, before)?.root ?? null;
    try {
        for (const [id, ruleSet, needsRoot, collector] of BUILTIN_COLLECTORS) {
            if (!selectedIds.has(id) || (needsRoot && !root)) continue;
            const targets = fileFindings.filter((f) => ruleSet.has(f.rule));
            const ed = targets.length > 0 ? collector(root, before, targets, relFile) : [];
            if (ed.length > 0) {
                allByteEdits.push(...ed);
                appliedRules.push(id);
            }
        }
    } finally {
        root?._tree?.delete?.();
    }
    const postAdapterFallbacks = [];
    for (const af of adapterFixers) {
        const targets = fileFindings.filter((f) => f.rule === (af.rule ?? af.id));
        if (targets.length === 0) continue;
        const res = af.applyFile(relFile, before, targets);
        if (!res.changed) continue;
        const lineEdits = collectSameLineByteEdits(before, res.content);
        if (lineEdits && lineEdits.length > 0) {
            allByteEdits.push(...lineEdits);
            appliedRules.push(af.id);
            if (af.semanticWarning) warnings.push(`${af.id} (${relFile}): ${af.semanticWarning}`);
        } else {
            postAdapterFallbacks.push(af);
        }
    }
    const appliedRes = applyByteEdits(before, allByteEdits);
    let current = appliedRes.content;
    let totalEdits = appliedRes.appliedCount;
    for (const af of postAdapterFallbacks) {
        const targets = remapTargetLinesAfterEdits(
            before,
            allByteEdits,
            fileFindings.filter((f) => f.rule === (af.rule ?? af.id)),
        );
        const res = af.applyFile(relFile, current, targets);
        if (res.changed) {
            current = res.content;
            totalEdits += res.edits;
            appliedRules.push(af.id);
            if (af.semanticWarning) warnings.push(`${af.id} (${relFile}): ${af.semanticWarning}`);
        }
    }
    if (current === before || totalEdits === 0) return null;
    const syntax = checkSyntaxDeltaSync(relFile, before, current);
    if (syntax && !syntax.ok) {
        return {
            skipped: {
                file: relFile,
                rules: appliedRules,
                line: syntax.firstErrorLine,
                snippet: syntax.firstErrorSnippet,
            },
        };
    }
    return {
        staged: {
            relFile,
            realFile: safe.realFile,
            originalBytes,
            nextContent: current,
            rules: appliedRules,
            edits: totalEdits,
            warnings,
        },
    };
}

function writeStagedFilesAtomic(staged, changes) {
    const written = [];
    for (let i = 0; i < staged.length; i++) {
        const entry = staged[i];
        try {
            accessSync(entry.realFile, fsConstants.W_OK);
            writeFileAtomic(entry.realFile, entry.nextContent);
            written.push(entry);
            changes[i].written = true;
        } catch (err) {
            const restoreErrors = restoreOriginalFiles(written);
            for (const c of changes) c.written = false;
            return {
                ok: false,
                error: `Atomic write failed on ${entry.relFile}: ${err instanceof Error ? err.message : String(err)}`,
                restoreErrors,
            };
        }
    }
    return { ok: true };
}

async function verifyAppliedFixesWithTests(absRoot, contextDir, staged, changes, rollbackOnFail, baseSummary) {
    const testResult = await runImpactTests(absRoot, {
        contextDir: contextDir ?? undefined,
        targets: staged.map((s) => s.relFile),
    });
    const testSummary = formatImpactTestResult(testResult);
    if (!testResult.ok && !testResult.skipped) {
        if (rollbackOnFail === true) {
            const restoreErrors = restoreOriginalFiles(staged);
            for (const c of changes) c.written = false;
            return {
                ...baseSummary,
                ok: false,
                applied: false,
                dryRun: false,
                rolledBack: true,
                testsFailed: true,
                testResult,
                testSummary,
                ...(restoreErrors.length > 0 ? { restoreErrors } : {}),
                error: "Coupled tests failed after autofix; all modified files were rolled back.",
            };
        }
        return {
            ...baseSummary,
            ok: false,
            applied: true,
            dryRun: false,
            rolledBack: false,
            testsFailed: true,
            testResult,
            testSummary,
            error: "Coupled tests failed after autofix (edits preserved on disk).",
        };
    }
    return {
        ...baseSummary,
        ok: true,
        applied: true,
        dryRun: false,
        rolledBack: false,
        testsFailed: false,
        testResult,
        testSummary,
    };
}

export async function applyHealthFixes(
    repoRoot,
    findings,
    { rule = null, rules = null, apply = false, test = false, rollbackOnFail = false, contextDir = null } = {},
) {
    const absRoot = resolve(repoRoot);
    const available = listAvailableFixers(absRoot);
    const requested = [...(Array.isArray(rules) ? rules : []), ...(rule ? [rule] : [])]
        .map((r) => String(r || "").trim())
        .filter(Boolean);
    const unknown = requested.filter((r) => !available.some((f) => fixerMatchesRule(f, r)));
    const selected =
        requested.length > 0 ? available.filter((f) => requested.some((r) => fixerMatchesRule(f, r))) : available;
    if (requested.length > 0 && (unknown.length > 0 || selected.length === 0)) {
        const bad = unknown.length > 0 ? unknown.join(", ") : requested.join(", ");
        return {
            ok: false,
            error: `Unknown fixer "${bad}". Available: ${available.map((f) => f.id).join(", ")}`,
            applied: false,
            rolledBack: false,
            changes: [],
            skippedSyntaxErrors: [],
        };
    }
    const byFile = new Map();
    for (const f of (findings ?? []).filter((x) => !x.waived)) {
        const rel = normPath(f.file);
        if (!rel) continue;
        let list = byFile.get(rel);
        if (!list) byFile.set(rel, (list = []));
        list.push(f);
    }
    const touchedFiles = [...byFile.keys()];
    await warmGrammars(touchedFiles);
    const selectedIds = new Set(selected.map((s) => s.id));
    const adapterFixers = isRobloxAdapterActive(absRoot)
        ? LUAU_ROBLOX_FIXERS.filter((af) => selectedIds.has(af.id))
        : [];
    const changes = [],
        staged = [],
        skippedSyntaxErrors = [],
        warnings = [],
        realRoot = tryRealpath(absRoot) || absRoot;

    // Stage all syntax-verified edits and capture exact original Buffers in memory before any write.
    for (const [relFile, fileFindings] of byFile) {
        const res = stageFileFix(absRoot, realRoot, relFile, fileFindings, selectedIds, adapterFixers);
        if (!res) continue;
        if (res.skipped) {
            skippedSyntaxErrors.push(res.skipped);
            continue;
        }
        staged.push(res.staged);
        if (res.staged.warnings?.length) warnings.push(...res.staged.warnings);
        changes.push({ file: relFile, rules: res.staged.rules, edits: res.staged.edits, written: false });
    }

    const baseSummary = {
        fixers: selected.map((s) => s.id),
        filesChanged: changes.length,
        totalEdits: changes.reduce((sum, c) => sum + c.edits, 0),
        changes,
        skippedSyntaxErrors,
        ...(warnings.length > 0 ? { warnings } : {}),
    };
    if (!apply) return { ok: true, applied: false, dryRun: true, rolledBack: false, ...baseSummary };

    const writeRes = writeStagedFilesAtomic(staged, changes);
    if (!writeRes.ok) {
        return {
            ...baseSummary,
            ok: false,
            applied: false,
            dryRun: false,
            rolledBack: true,
            filesChanged: 0,
            totalEdits: 0,
            error: writeRes.error,
            ...(writeRes.restoreErrors.length > 0 ? { restoreErrors: writeRes.restoreErrors } : {}),
        };
    }

    if (test && changes.length > 0) {
        return verifyAppliedFixesWithTests(absRoot, contextDir, staged, changes, rollbackOnFail, baseSummary);
    }
    return { ok: true, applied: true, dryRun: false, rolledBack: false, ...baseSummary };
}
