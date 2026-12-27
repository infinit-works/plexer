/**
 * Single-pass `web-tree-sitter` TreeCursor utilities for `plexer health` (`src/health/ast-cursor.js`).
 */

export const COMMENT_TYPES = new Set(["comment", "line_comment", "block_comment"]);
export const FN_TYPES = new Set([
    "function_declaration",
    "generator_function_declaration",
    "function_definition",
    "function_item",
    "method_definition",
    "method_declaration",
    "arrow_function",
    "function_expression",
    "function",
]);
export const BLOCK_TYPES = new Set(["statement_block", "block", "suite", "compound_statement"]);
export const TERMINATOR_TYPES = new Set([
    "return_statement",
    "throw_statement",
    "break_statement",
    "continue_statement",
    "raise_statement",
]);
const BRANCH_NESTING_TYPES = new Set([
    "if_statement",
    "for_statement",
    "for_in_statement",
    "for_of_statement",
    "while_statement",
    "do_statement",
    "switch_statement",
    "catch_clause",
    "except_clause",
    "ternary_expression",
    "conditional_expression",
    "match_expression",
]);
export const IDENT_REF_TYPES = new Set([
    "identifier",
    "type_identifier",
    "jsx_identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
]);

const LOGIC_OP_QUICK_RE = /&&|\|\|/;

export function nodeSlice(node, content) {
    return typeof content === "string" ? content.slice(node.startIndex, node.endIndex) : String(node.text || "");
}

export function getFnName(node) {
    if (!node) return null;
    const nameNode = node.childForFieldName?.("name");
    if (nameNode?.text) return nameNode.text;
    const p = node.parent;
    if (p && (p.type === "variable_declarator" || p.type === "pair" || p.type === "assignment_expression")) {
        const lhs = p.childForFieldName?.("name") ?? p.childForFieldName?.("left") ?? p.childForFieldName?.("key");
        if (lhs?.text) return lhs.text.slice(0, 64);
    }
    return null;
}

export function getExecutableStatements(blockNode) {
    const out = [];
    if (!blockNode) return out;
    for (let i = 0, n = blockNode.namedChildCount || 0; i < n; i++) {
        const ch = blockNode.namedChild(i);
        if (ch && !COMMENT_TYPES.has(ch.type) && ch.type !== "empty_statement") out.push(ch);
    }
    return out;
}

export function spanTouchesLines(startLine, endLine, touchedSet) {
    if (!touchedSet) return true;
    for (let ln = startLine; ln <= endLine; ln++) if (touchedSet.has(ln)) return true;
    return false;
}

export function walkTreeCursor(root, onEnter, onExit = null) {
    const cursor = root.walk();
    try {
        let done = false;
        while (!done) {
            const skip = onEnter(cursor) === true;
            if (!skip && cursor.gotoFirstChild()) continue;
            if (onExit) onExit(cursor);
            if (cursor.gotoNextSibling()) continue;
            while (true) {
                if (!cursor.gotoParent()) {
                    done = true;
                    break;
                }
                if (onExit) onExit(cursor);
                if (cursor.gotoNextSibling()) break;
            }
        }
    } finally {
        cursor.delete();
    }
}

export function recordCommentRange(cursor, lines, rangesByLine) {
    const sr = cursor.startPosition?.row ?? 0;
    const sc = cursor.startPosition?.column ?? 0;
    const er = cursor.endPosition?.row ?? sr;
    const ec = cursor.endPosition?.column ?? sc;
    for (let r = sr; r <= er; r++) {
        const lineText = lines[r];
        if (lineText === undefined) continue;
        let arr = rangesByLine.get(r + 1);
        if (!arr) rangesByLine.set(r + 1, (arr = []));
        arr.push([r === sr ? sc : 0, r === er ? ec : lineText.length]);
    }
}

export function extractCommentOnlyLines(root, lines, precomputedRangesByLine = null) {
    const commentOnly = new Set();
    if (!Array.isArray(lines) || lines.length === 0 || (!root && !precomputedRangesByLine)) return commentOnly;
    let rangesByLine = precomputedRangesByLine;
    if (!rangesByLine) {
        rangesByLine = new Map();
        walkTreeCursor(root, (cursor) => {
            if (cursor.nodeIsNamed && COMMENT_TYPES.has(cursor.nodeType)) {
                recordCommentRange(cursor, lines, rangesByLine);
                return true;
            }
            return false;
        });
    }
    for (const [lineNum, ranges] of rangesByLine) {
        const lineText = lines[lineNum - 1] ?? "";
        let hasNonWs = false,
            allInComment = true;
        for (let col = 0; col < lineText.length; col++) {
            const ch = lineText[col];
            if (ch === " " || ch === "\t" || ch === "\r") continue;
            hasNonWs = true;
            if (!ranges.some(([s, e]) => col >= s && col < e)) {
                allInComment = false;
                break;
            }
        }
        if (hasNonWs && allInComment) commentOnly.add(lineNum);
    }
    return commentOnly;
}

export function extractJsTsImportSpecifiers(root, content = null) {
    const out = [];
    if (!root) return out;
    const unquote = (node) => (node?.type === "string" ? nodeSlice(node, content).replace(/^["']|["']$/g, "") : "");
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const node = root.namedChild(i);
        if (node && (node.type === "import_statement" || node.type === "export_statement")) {
            const spec = unquote(node.childForFieldName?.("source"));
            if (spec) out.push({ spec, line: (node.startPosition?.row ?? 0) + 1 });
        }
    }
    if (typeof content === "string" && !content.includes("require(") && !content.includes("import(")) return out;

    let tryDepth = 0;
    walkTreeCursor(
        root,
        (cursor) => {
            if (!cursor.nodeIsNamed) return false;
            const type = cursor.nodeType;
            if (type === "try_statement") tryDepth += 1;
            else if (type === "call_expression") {
                const head =
                    typeof content === "string"
                        ? content.slice(cursor.startIndex, Math.min(cursor.endIndex, cursor.startIndex + 16))
                        : null;
                if (!head || /^(?:require|import)\s*\(/.test(head)) {
                    const node = cursor.currentNode;
                    const fn = node.childForFieldName?.("function");
                    const fnText = fn ? nodeSlice(fn, content) : "";
                    if (
                        fn &&
                        ((fn.type === "identifier" && fnText === "require") || (fn.type === "import" && tryDepth === 0))
                    ) {
                        const spec = unquote(node.childForFieldName?.("arguments")?.namedChild?.(0));
                        if (spec) out.push({ spec, line: (node.startPosition?.row ?? 0) + 1 });
                    }
                }
            }
            return false;
        },
        (cursor) => {
            if (tryDepth > 0 && cursor.nodeIsNamed && cursor.nodeType === "try_statement") tryDepth -= 1;
        },
    );
    return out;
}

function isFlatEarlyGuardIf(node) {
    if (node.childForFieldName?.("alternative")) return false;
    const cons = node.childForFieldName?.("consequence");
    if (!cons) return false;
    if (TERMINATOR_TYPES.has(cons.type)) return true;
    if (!BLOCK_TYPES.has(cons.type)) return false;
    const stmts = getExecutableStatements(cons);
    return stmts.length === 1 && TERMINATOR_TYPES.has(stmts[0].type);
}

function scoreBodyNode(cursor, type, curNest, content, checkLocals, decls, metrics) {
    if (BRANCH_NESTING_TYPES.has(type)) {
        const node = cursor.currentNode;
        const isElseIf = type === "if_statement" && node.parent?.type === "else_clause";
        const isFlat =
            isElseIf ||
            type === "ternary_expression" ||
            type === "conditional_expression" ||
            (type === "if_statement" && isFlatEarlyGuardIf(node));
        if (isFlat) {
            metrics.complexity += 1;
            return curNest;
        }
        metrics.complexity += 1 + curNest;
        const nextNest = curNest + 1;
        if (nextNest > metrics.maxNesting) metrics.maxNesting = nextNest;
        return nextNest;
    }
    if (type === "else_clause") {
        const node = cursor.currentNode;
        if (!(node.namedChildCount === 1 && node.namedChild(0)?.type === "if_statement")) metrics.complexity += 1;
        return curNest;
    }
    if (type === "binary_expression" && LOGIC_OP_QUICK_RE.test(content.slice(cursor.startIndex, cursor.endIndex))) {
        const node = cursor.currentNode;
        const opNode = node.childForFieldName?.("operator");
        const op = opNode ? content.slice(opNode.startIndex, opNode.endIndex) : "";
        if (op === "&&" || op === "||") {
            const pOpNode =
                node.parent?.type === "binary_expression" ? node.parent.childForFieldName?.("operator") : null;
            if ((pOpNode ? content.slice(pOpNode.startIndex, pOpNode.endIndex) : null) !== op) metrics.complexity += 1;
        }
        return curNest;
    }
    if (checkLocals && type === "variable_declarator") {
        const nameNode = cursor.currentNode.childForFieldName?.("name");
        if (nameNode?.type === "identifier") {
            const nm = content.slice(nameNode.startIndex, nameNode.endIndex);
            if (nm && !nm.startsWith("_")) decls.push({ name: nm, line: (nameNode.startPosition?.row ?? 0) + 1 });
        }
    }
    return curNest;
}

export function analyzeFunctionBodyMetrics(filePath, fnNode, fnName, content, findings) {
    const body = fnNode.childForFieldName?.("body");
    if (!body) return { complexity: 0, maxNesting: 0 };
    const checkLocals = BLOCK_TYPES.has(body.type);
    const metrics = { complexity: 0, maxNesting: 0 },
        decls = [];
    const refCounts = checkLocals ? new Map() : null;

    const cursor = body.walk();
    try {
        const nestingStack = [0],
            nestedFnStack = [false];
        let done = false,
            atRoot = true;
        while (!done) {
            const curNest = nestingStack[nestingStack.length - 1];
            const inNestedFn = nestedFnStack[nestedFnStack.length - 1];
            let nextNest = curNest,
                nextInNested = inNestedFn;

            if (cursor.nodeIsNamed) {
                const type = cursor.nodeType;
                const isSubFn = !atRoot && FN_TYPES.has(type);
                nextInNested = inNestedFn || isSubFn;
                if (!inNestedFn && !isSubFn)
                    nextNest = scoreBodyNode(cursor, type, curNest, content, checkLocals, decls, metrics);
                if (refCounts && IDENT_REF_TYPES.has(type)) {
                    const nm = content.slice(cursor.startIndex, cursor.endIndex);
                    refCounts.set(nm, (refCounts.get(nm) || 0) + 1);
                }
            }
            atRoot = false;
            if ((!nextInNested || checkLocals) && cursor.gotoFirstChild()) {
                nestingStack.push(nextNest);
                nestedFnStack.push(nextInNested);
                continue;
            }
            if (nestingStack.length > 1 && cursor.gotoNextSibling()) continue;
            while (true) {
                if (nestingStack.length <= 1) {
                    done = true;
                    break;
                }
                nestingStack.pop();
                nestedFnStack.pop();
                if (!cursor.gotoParent()) {
                    done = true;
                    break;
                }
                if (nestingStack.length > 1 && cursor.gotoNextSibling()) break;
            }
        }
    } finally {
        cursor.delete();
    }

    if (refCounts) {
        for (const d of decls) {
            if ((refCounts.get(d.name) || 0) <= 1) {
                findings.push({
                    rule: "unused_local",
                    category: "dead_code",
                    severity: "low",
                    file: filePath,
                    line: d.line,
                    endLine: d.line,
                    symbol: fnName ? `${fnName}.${d.name}` : d.name,
                    message: `Unused local variable \`${d.name}\`${fnName ? ` in \`${fnName}\`` : ""}.`,
                });
            }
        }
    }
    return metrics;
}
