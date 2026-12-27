/**
 * AST-guarded `extract` function structural refactor (`src/edit/refactor/extract.js`).
 */
import { readFileSync } from "node:fs";
import { warmGrammars } from "../../graph/grammars.js";
import { resolvePatchTargetFile } from "../patch.js";
import { isFileLikeNode } from "../../util/fs.js";
import { escapeRegExp, parseNodeSpan } from "../../util/spans.js";
import {
    VALID_IDENT_RE,
    collectIdentifiersInCode,
    computeLineOffsets,
    decodeStrictUtf8,
    extractParamMeta,
    finalizeRefactorPlan,
    findBalancedClose,
    keywordsForLang,
    langOfFile,
    loadOrBuildGraph,
    maskCodePreservingLayout,
    normalizeRel,
    splitLinesPreservingEols,
    splitTopLevelDelimited,
    withAst,
} from "./shared.js";

export { collectIdentifiersInCode };

// ============================================================================
// OP 2: extract <file:Lx-Ly> <newName>
// ============================================================================

const ENCLOSING_FN_TYPES = new Set([
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "arrow_function",
    "method_definition",
    "function_definition",
]);

const TAB_WIDTH = 4;

function visualIndentWidth(ws) {
    let cols = 0;
    for (let i = 0; i < ws.length; i++) {
        if (ws[i] === "\t") cols += TAB_WIDTH - (cols % TAB_WIDTH);
        else cols += 1;
    }
    return cols;
}

function stripVisualIndent(line, targetCols) {
    let i = 0;
    let cols = 0;
    while (i < line.length && cols < targetCols) {
        if (line[i] === "\t") cols += TAB_WIDTH - (cols % TAB_WIDTH);
        else if (line[i] === " ") cols += 1;
        else break;
        i++;
    }
    return line.slice(i);
}

function detectIndentUnit(lines) {
    for (const l of lines) {
        const m = /^(\t| {2,4})\S/.exec(l);
        if (m) return m[1];
    }
    return "    ";
}

function isAstFnNode(node, lang) {
    return (
        ENCLOSING_FN_TYPES.has(node.type) || (lang === "luau" && /function/.test(node.type) && !/call/.test(node.type))
    );
}

function isAstNodeAsync(node, lang) {
    if (!node) return false;
    for (let i = 0; i < (node.childCount || 0); i++) {
        const ch = node.child(i);
        if (!ch) continue;
        if (ch.type === "async") return true;
        if (
            ch.type === "statement_block" ||
            ch.type === "block" ||
            ch.type === "parameters" ||
            ch.type === "formal_parameters"
        )
            break;
    }
    if (lang === "py") return /^\s*async\s+def\b/.test(node.text || "");
    if (lang === "js") {
        const head = String(node.text || "").slice(0, 80);
        return /^\s*(?:export\s+(?:default\s+)?)?async\b/.test(head);
    }
    return false;
}

function astHasAwaitInRange(root, startIdx, endIdx, lang) {
    if (!root) return false;
    const stack = [root];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || cur.endIndex < startIdx || cur.startIndex > endIdx) continue;
        if (cur.startIndex >= startIdx && cur.endIndex <= endIdx && cur.type === "await_expression") return true;
        if (cur.startIndex >= startIdx && cur.endIndex <= endIdx && cur.type === "await") return true;
        // Do not descend into nested function bodies whose own `async` governs `await`.
        if (cur.startIndex > startIdx && cur.endIndex <= endIdx && isAstFnNode(cur, lang)) continue;
        for (let i = (cur.childCount || 0) - 1; i >= 0; i--) stack.push(cur.child(i));
    }
    return false;
}

function astHasEarlyReturn(root, selStartIdx, selEndIdx, lang) {
    if (!root) return { early: false, hasTailReturn: false };
    const topStmtsInSel = [];
    const returnsInSel = [];
    const stack = [{ node: root, nestedFn: false, depthInSel: 0 }];
    while (stack.length > 0) {
        const { node, nestedFn, depthInSel } = stack.pop();
        if (!node || node.endIndex <= selStartIdx || node.startIndex >= selEndIdx) continue;
        const fullyInside = node.startIndex >= selStartIdx && node.endIndex <= selEndIdx;
        if (
            fullyInside &&
            !nestedFn &&
            depthInSel === 0 &&
            (node.type.endsWith("_statement") ||
                node.type.endsWith("_declaration") ||
                node.type === "return_statement" ||
                node.type === "expression_statement")
        ) {
            topStmtsInSel.push(node);
            if (node.type === "return_statement") {
                returnsInSel.push({ node, isTopLevel: true });
            }
            // Descend to look for nested returns inside this statement (e.g. `if (x) return 1;`).
            for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) {
                const ch = node.namedChild(i);
                stack.push({ node: ch, nestedFn: isAstFnNode(ch, lang), depthInSel: 1 });
            }
            continue;
        }
        if (fullyInside && !nestedFn && node.type === "return_statement") {
            returnsInSel.push({ node, isTopLevel: false });
            continue;
        }
        if (fullyInside && isAstFnNode(node, lang)) continue;
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) {
            stack.push({ node: node.namedChild(i), nestedFn, depthInSel });
        }
    }
    if (returnsInSel.length === 0) return { early: false, hasTailReturn: false };
    if (returnsInSel.length === 1 && returnsInSel[0].isTopLevel) {
        const lastStmt = topStmtsInSel[topStmtsInSel.length - 1];
        if (lastStmt && lastStmt.id === returnsInSel[0].node.id) {
            return { early: false, hasTailReturn: true };
        }
    }
    return { early: true, hasTailReturn: false };
}

function collectAstBindingNames(root, lang) {
    const names = new Set();
    if (!root) return names;
    const stack = [root];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        const t = cur.type;
        if (
            t === "function_declaration" ||
            t === "generator_function_declaration" ||
            t === "class_declaration" ||
            t === "function_definition" ||
            t === "class_definition" ||
            t === "local_function"
        ) {
            const nm = cur.childForFieldName?.("name");
            if (nm?.text) names.add(nm.text);
        } else if (t === "variable_declarator") {
            collectPatternBoundNames(cur.childForFieldName?.("name"), names, lang);
        } else if (t === "import_specifier" || t === "namespace_import" || t === "aliased_import") {
            const nm =
                cur.childForFieldName?.("alias") ??
                cur.childForFieldName?.("name") ??
                cur.namedChild(cur.namedChildCount - 1);
            if (nm?.text) names.add(nm.text.split(".")[0]);
        } else if (t === "import_clause") {
            for (let i = 0; i < (cur.namedChildCount || 0); i++) {
                const ch = cur.namedChild(i);
                if (ch?.type === "identifier" && ch.text) names.add(ch.text);
            }
        } else if (t === "assignment" && lang === "py") {
            collectPatternBoundNames(cur.childForFieldName?.("left"), names, lang);
        }
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
    }
    return names;
}

function collectPatternBoundNames(node, outSet, lang) {
    if (!node) return;
    const kw = keywordsForLang(lang);
    const stack = [node];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        const t = cur.type;
        if (t === "identifier" || t === "shorthand_property_identifier_pattern") {
            if (cur.text && !kw.has(cur.text) && VALID_IDENT_RE.test(cur.text)) outSet.add(cur.text);
            continue;
        }
        if (
            t === "assignment_pattern" ||
            t === "object_assignment_pattern" ||
            t === "default_parameter" ||
            t === "typed_default_parameter"
        ) {
            stack.push(cur.childForFieldName?.("left") ?? cur.childForFieldName?.("name") ?? cur.namedChild(0));
            continue;
        }
        if (t === "pair_pattern") {
            stack.push(cur.childForFieldName?.("value"));
            continue;
        }
        if (t === "attribute" || t === "subscript" || t === "subscript_expression" || t === "member_expression")
            continue;
        if (
            t === "object_pattern" ||
            t === "array_pattern" ||
            t === "rest_pattern" ||
            t === "tuple_pattern" ||
            t === "list_pattern" ||
            t === "pattern_list" ||
            t === "expression_list" ||
            t === "parenthesized_expression" ||
            t === "list_splat_pattern" ||
            t === "variable_list"
        ) {
            for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
        }
    }
}

function collectAstIdentsInRange(root, startIdx, endIdx, lang) {
    const kw = keywordsForLang(lang);
    const ordered = [];
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || cur.endIndex <= startIdx || cur.startIndex >= endIdx) continue;
        if (cur.type === "comment") continue;
        if (cur.type === "string" || cur.type === "template_string") {
            // Descend into Python f-string `interpolation` and JS `template_substitution` children only!
            for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) {
                const ch = cur.namedChild(i);
                if (ch && (ch.type === "interpolation" || ch.type === "template_substitution")) stack.push(ch);
            }
            continue;
        }
        if (
            cur.startIndex >= startIdx &&
            cur.endIndex <= endIdx &&
            (cur.type === "identifier" || cur.type === "shorthand_property_identifier")
        ) {
            const p = cur.parent;
            const isPropAccess =
                p &&
                (((p.type === "member_expression" || p.type === "optional_chain_expression") &&
                    p.childForFieldName?.("property")?.id === cur.id) ||
                    (p.type === "attribute" && p.childForFieldName?.("attribute")?.id === cur.id) ||
                    (p.type === "dot_index_expression" && p.childForFieldName?.("field")?.id === cur.id) ||
                    (p.type === "pair" && p.childForFieldName?.("key")?.id === cur.id) ||
                    (p.type === "keyword_argument" && p.childForFieldName?.("name")?.id === cur.id));
            const name = cur.text;
            if (!isPropAccess && name && !kw.has(name) && !seen.has(name)) {
                seen.add(name);
                ordered.push(name);
            }
            continue;
        }
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
    }
    return ordered;
}

const AST_NESTED_BLOCK_TYPES = new Set([
    "statement_block",
    "block",
    "if_statement",
    "for_statement",
    "for_in_statement",
    "for_of_statement",
]);
const AST_FOR_DECL_TYPES = new Set([
    "for_statement",
    "for_in_statement",
    "for_of_statement",
    "for_generic_clause",
    "for_numeric_clause",
]);

function collectPatternSet(node, lang) {
    const s = new Set();
    collectPatternBoundNames(node, s, lang);
    return s;
}

function recordAstNodeDeclsAndMuts(cur, lang, allowDecl, addDecl, addMut) {
    const t = cur.type;
    if (t === "variable_declarator") {
        if (!allowDecl) return;
        const isConst = cur.parent?.text?.trimStart().startsWith("const ");
        for (const nm of collectPatternSet(cur.childForFieldName?.("name"), lang)) addDecl(nm, !isConst);
        return;
    }
    if (t === "function_declaration" || t === "generator_function_declaration" || t === "local_function") {
        const nm = cur.childForFieldName?.("name")?.text;
        if (nm && allowDecl) addDecl(nm, false);
        return;
    }
    if ((t === "assignment" || t === "named_expression") && lang === "py") {
        const lhs = cur.childForFieldName?.("left") ?? cur.childForFieldName?.("name");
        for (const nm of collectPatternSet(lhs, lang)) {
            addDecl(nm, true);
            addMut(nm);
        }
        return;
    }
    if (t === "augmented_assignment" && lang === "py") {
        const lhs = cur.childForFieldName?.("left");
        if (lhs?.type === "identifier" && lhs.text) addMut(lhs.text);
        return;
    }
    if (t === "assignment_expression" || t === "augmented_assignment_expression") {
        for (const nm of collectPatternSet(cur.childForFieldName?.("left"), lang)) addMut(nm);
        return;
    }
    if (t === "update_expression") {
        const arg = cur.childForFieldName?.("argument") ?? cur.namedChild(0);
        if (arg?.type === "identifier" && arg.text) addMut(arg.text);
        return;
    }
    if (AST_FOR_DECL_TYPES.has(t)) {
        const lhs = cur.childForFieldName?.("left") ?? cur.childForFieldName?.("name");
        for (const nm of collectPatternSet(lhs, lang)) addDecl(nm, true);
        return;
    }
    if (t === "with_item" && lang === "py") {
        const alias = cur.childForFieldName?.("value")?.childForFieldName?.("alias");
        if (alias?.type === "identifier") addDecl(alias.text, true);
        return;
    }
    if (t === "variable_declaration" && lang === "luau" && /^\s*local\b/.test(cur.text || "")) {
        const vl = cur.namedChild(0)?.namedChild?.(0);
        for (const nm of collectPatternSet(vl, lang)) addDecl(nm, true);
    }
}

function collectAstDeclaredAndMutatedInRange(root, startIdx, endIdx, lang, { includeNestedBlocks = false } = {}) {
    const kw = keywordsForLang(lang);
    const declared = [];
    const declSet = new Set();
    const mutated = [];
    const mutSet = new Set();
    const addDecl = (name, mutable = false) => {
        if (!name || kw.has(name) || !VALID_IDENT_RE.test(name) || declSet.has(name)) return;
        declSet.add(name);
        declared.push({ name, mutable });
    };
    const addMut = (name) => {
        if (!name || kw.has(name) || !VALID_IDENT_RE.test(name) || mutSet.has(name)) return;
        mutSet.add(name);
        mutated.push(name);
    };

    const stack = [{ node: root, inNestedBlock: false }];
    while (stack.length > 0) {
        const { node: cur, inNestedBlock } = stack.pop();
        if (!cur || cur.endIndex <= startIdx || cur.startIndex >= endIdx) continue;
        const fullyInside = cur.startIndex >= startIdx && cur.endIndex <= endIdx;
        if (fullyInside) {
            recordAstNodeDeclsAndMuts(cur, lang, includeNestedBlocks || !inNestedBlock, addDecl, addMut);
        }
        // Track whether we entered a closed nested block inside [startIdx, endIdx].
        const nextNested = inNestedBlock || (fullyInside && AST_NESTED_BLOCK_TYPES.has(cur.type));
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) {
            stack.push({ node: cur.namedChild(i), inNestedBlock: nextNested });
        }
    }
    return { declared, declSet, mutated, mutSet };
}

function collectDeclaredAndMutatedVars(code, lang) {
    const masked = maskCodePreservingLayout(code, lang);
    const kw = keywordsForLang(lang);
    const declared = [];
    const declSet = new Set();
    const mutated = [];
    const mutSet = new Set();
    const addDecl = (name, mutable = false) => {
        if (!name || kw.has(name) || !VALID_IDENT_RE.test(name) || declSet.has(name)) return;
        declSet.add(name);
        declared.push({ name, mutable });
    };
    const addMut = (name) => {
        if (!name || kw.has(name) || !VALID_IDENT_RE.test(name) || mutSet.has(name)) return;
        mutSet.add(name);
        mutated.push(name);
    };

    if (lang === "js") {
        // Handle multi-declarations: `let a = 1, b = 2;`
        const declStmtRe = /\b(const|let|var)\s+([^;\n]+)/g;
        for (const m of masked.matchAll(declStmtRe)) {
            const mut = m[1] !== "const";
            for (const part of splitTopLevelDelimited(m[2], { lang })) {
                const lhs = part.raw.split("=")[0].trim();
                if (lhs.startsWith("{") && lhs.endsWith("}")) {
                    for (const p of lhs.slice(1, -1).split(",")) {
                        const cleaned = p.split("=")[0].trim();
                        const aliasM = /:\s*([A-Za-z_$][\w$]*)$/.exec(cleaned);
                        addDecl(aliasM ? aliasM[1] : cleaned.replace(/^\.{3}/, "").trim(), mut);
                    }
                } else if (lhs.startsWith("[") && lhs.endsWith("]")) {
                    for (const p of lhs.slice(1, -1).split(",")) {
                        addDecl(
                            p
                                .split("=")[0]
                                .replace(/^\.{3}/, "")
                                .trim(),
                            mut,
                        );
                    }
                } else {
                    const idM = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(lhs);
                    if (idM) addDecl(idM[1], mut);
                }
            }
        }
        const fnDeclRe = /\bfunction\*?\s+([A-Za-z_$][\w$]*)\s*\(/g;
        for (const m of masked.matchAll(fnDeclRe)) addDecl(m[1], false);
        const assignRe = /(?<![A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*(?:\+=|-=|\*=|\/=|%=|\|\|=|&&=|\?\?=|=(?!=|>))/g;
        for (const m of masked.matchAll(assignRe)) {
            const before = masked.slice(Math.max(0, m.index - 12), m.index);
            if (/\b(?:const|let|var)\s+$/.test(before)) continue;
            addMut(m[1]);
        }
        const incRe = /(?:\+\+|--)\s*([A-Za-z_$][\w$]*)|(?<![A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*(?:\+\+|--)/g;
        for (const m of masked.matchAll(incRe)) addMut(m[1] || m[2]);
    } else if (lang === "py") {
        const pyAssignRe =
            /(?:^|\n)[ \t]*([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w]*)*)(?:\s*:\s*[^=\n]+)?\s*(?:\+=|-=|\*=|\/=|=(?!=))/g;
        for (const m of masked.matchAll(pyAssignRe)) {
            const isAug = /[+\-*/]=/.test(m[0]);
            for (const nm of m[1].split(",")) {
                const t = nm.trim();
                if (isAug) addMut(t);
                else {
                    addDecl(t, true);
                    addMut(t);
                }
            }
        }
        for (const m of masked.matchAll(/\bfor\s+([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w]*)*)\s+in\b/g)) {
            for (const nm of m[1].split(",")) addDecl(nm.trim(), true);
        }
        for (const m of masked.matchAll(/([A-Za-z_][\w]*)\s*:=/g)) addDecl(m[1], true);
    } else if (lang === "luau") {
        const localRe = /\blocal\s+(?:function\s+)?([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w]*)*)/g;
        for (const m of masked.matchAll(localRe)) {
            for (const nm of m[1].split(",")) addDecl(nm.trim(), true);
        }
        for (const m of masked.matchAll(/\bfor\s+([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w]*)*)\s*(?:=|in\b)/g)) {
            for (const nm of m[1].split(",")) addDecl(nm.trim(), true);
        }
        const assignRe = /(?<![A-Za-z0-9_$.])([A-Za-z_][\w]*)\s*(?:\+=|-=|\*=|\/=|\.\.=|=(?!=))/g;
        for (const m of masked.matchAll(assignRe)) {
            const before = masked.slice(Math.max(0, m.index - 10), m.index);
            if (/\blocal\s+$/.test(before)) continue;
            addMut(m[1]);
        }
    }
    return { declared, declSet, mutated, mutSet };
}

function findEnclosingFunctionInAst(root, content, startLine, endLine, lang) {
    let best = null;
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        const s = (node.startPosition?.row ?? 0) + 1;
        const e = (node.endPosition?.row ?? s - 1) + 1;
        if (s > startLine || e < endLine) continue;
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
        const endOk = lang === "py" ? e >= endLine : e > endLine;
        if (!isAstFnNode(node, lang) || s >= startLine || !endOk) continue;
        if (best && e - s >= best.endLine - best.startLine) continue;

        // Walk up to determine enclosing class / enclosing outer function (for closures & Python methods!)
        let parentFn = null;
        let classNode = null;
        let topNode = node;
        let p = node.parent;
        while (p && p.type !== "program" && p.type !== "module" && p.type !== "chunk") {
            if (!classNode && (p.type === "class_body" || (lang === "py" && p.type === "class_definition"))) {
                classNode = p;
                break;
            }
            if (!parentFn && isAstFnNode(p, lang)) {
                parentFn = p;
                break;
            }
            topNode = p;
            p = p.parent;
        }
        // For nested closures inside another function, insert inside the outer function before the nested decl statement.
        const insertAnchor = parentFn ? topNode : classNode ? node : topNode;
        const paramNode = node.childForFieldName?.("parameters") ?? node.childForFieldName?.("parameter");
        const paramText = paramNode ? content.slice(paramNode.startIndex, paramNode.endIndex) : "";
        const pySelfOrCls =
            lang === "py" && classNode ? (/^\(\s*(self|cls)\b/.exec(paramText.trim())?.[1] ?? null) : null;
        best = {
            nodeStartIndex: node.startIndex,
            nodeEndIndex: node.endIndex,
            startLine: s,
            endLine: e,
            insertBeforeIndex: insertAnchor.startIndex,
            insertBeforeLine: (insertAnchor.startPosition?.row ?? 0) + 1,
            isMethod: node.type === "method_definition" || Boolean(classNode && lang === "py"),
            isInsideOuterFn: Boolean(parentFn),
            inClass: Boolean(classNode),
            pySelfOrCls,
            isAsync: isAstNodeAsync(node, lang),
            paramText,
        };
    }
    return best;
}

function findEnclosingFunctionInfo(root, content, startLine, endLine, lang, graph, rel) {
    if (root) {
        const best = findEnclosingFunctionInAst(root, content, startLine, endLine, lang);
        if (best) return best;
    }

    if (graph?.nodes?.length) {
        const offsets = computeLineOffsets(content);
        let best = null;
        for (const n of graph.nodes) {
            if (normalizeRel(n.path || n.file) !== rel || isFileLikeNode(n)) continue;
            if (!["function", "method"].includes(String(n.kind || "").toLowerCase())) continue;
            const sp = parseNodeSpan(n);
            const spEndOk = sp && (lang === "py" ? sp.end >= endLine : sp.end > endLine);
            if (!sp || sp.start >= startLine || !spEndOk) continue;
            if (!best || sp.end - sp.start < best.endLine - best.startLine) {
                const headerLine = content.slice(offsets[sp.start - 1], offsets[sp.start]);
                best = {
                    nodeStartIndex: offsets[sp.start - 1],
                    nodeEndIndex: offsets[Math.min(offsets.length - 1, sp.end)],
                    startLine: sp.start,
                    endLine: sp.end,
                    insertBeforeIndex: offsets[sp.start - 1],
                    insertBeforeLine: sp.start,
                    isMethod: n.kind === "method",
                    isInsideOuterFn: false,
                    inClass: n.kind === "method",
                    pySelfOrCls: (lang === "py" && /\(\s*(self|cls)\b/.exec(headerLine)?.[1]) || null,
                    isAsync: /^\s*(?:export\s+)?async\b/.test(headerLine),
                    paramText: headerLine,
                };
            }
        }
        if (best) return best;
    }
    return null;
}

function extractParamNamesFromHeader(headerText, lang) {
    const open = headerText.indexOf("(");
    if (open < 0) {
        const arrow = /^([A-Za-z_$][\w$]*)\s*=>/.exec(headerText.trim());
        return arrow ? [arrow[1]] : [];
    }
    const close = findBalancedClose(headerText, open, "(", ")", lang);
    if (close < 0) return [];
    const inner = headerText.slice(open + 1, close);
    const items = splitTopLevelDelimited(inner, { isParamList: true, lang });
    const names = [];
    for (let i = 0; i < items.length; i++) {
        const meta = extractParamMeta(items[i].raw, i, lang);
        if (VALID_IDENT_RE.test(meta.name)) {
            if (!(lang === "py" && (meta.name === "self" || meta.name === "cls"))) names.push(meta.name);
        } else {
            for (const id of collectIdentifiersInCode(meta.name, lang)) names.push(id);
        }
    }
    return names;
}

function collectAstBeforeScopeVars(root, fnStartIdx, selStartIdx, lang) {
    const vars = [];
    const seen = new Set();
    const add = (nm) => {
        if (nm && !seen.has(nm)) {
            seen.add(nm);
            vars.push(nm);
        }
    };
    const stack = [root];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || cur.endIndex <= fnStartIdx || cur.startIndex >= selStartIdx) continue;
        const t = cur.type;
        // Include loop/block declarations ONLY if the block actually ENCLOSES `selStartIdx`!
        const enclosesSel = cur.startIndex <= selStartIdx && cur.endIndex > selStartIdx;
        if (
            t === "statement_block" ||
            t === "block" ||
            t === "if_statement" ||
            t === "for_statement" ||
            t === "for_in_statement" ||
            t === "for_of_statement" ||
            t === "while_statement" ||
            t === "catch_clause"
        ) {
            if (!enclosesSel) continue; // sibling block already closed before selection!
            if (t === "for_statement" || t === "for_in_statement" || t === "for_of_statement") {
                const lhs = cur.childForFieldName?.("left") ?? cur.childForFieldName?.("name");
                const s = new Set();
                collectPatternBoundNames(lhs, s, lang);
                for (const nm of s) add(nm);
            } else if (t === "catch_clause") {
                const p = cur.childForFieldName?.("parameter") ?? cur.namedChild(0);
                const s = new Set();
                collectPatternBoundNames(p, s, lang);
                for (const nm of s) add(nm);
            }
        }
        if (cur.startIndex >= fnStartIdx && cur.endIndex <= selStartIdx) {
            if (t === "variable_declarator") {
                const s = new Set();
                collectPatternBoundNames(cur.childForFieldName?.("name"), s, lang);
                for (const nm of s) add(nm);
                continue;
            }
            if ((t === "assignment" || t === "named_expression") && lang === "py") {
                const s = new Set();
                collectPatternBoundNames(cur.childForFieldName?.("left") ?? cur.childForFieldName?.("name"), s, lang);
                for (const nm of s) add(nm);
                continue;
            }
            if (t === "with_item" && lang === "py") {
                const alias = cur.childForFieldName?.("value")?.childForFieldName?.("alias");
                if (alias?.type === "identifier") add(alias.text);
            }
            if (t === "variable_declaration" && lang === "luau" && /^\s*local\b/.test(cur.text || "")) {
                const assign = cur.namedChild(0);
                const s = new Set();
                collectPatternBoundNames(assign?.namedChild?.(0), s, lang);
                for (const nm of s) add(nm);
                continue;
            }
        }
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
    }
    return vars;
}

function analyzeExtractScope({ root, lines, sel, enclosing, lang }) {
    const beforeCode = lines.slice(enclosing.startLine - 1, sel.startLine - 1).join("\n");
    const selectedLines = lines.slice(sel.startLine - 1, sel.endLine);
    const selectedCode = selectedLines.join("\n");
    const afterCode = lines.slice(sel.endLine, enclosing.endLine).join("\n");
    const { startIdx: selStartIdx, endIdx: selEndIdx } = sel;
    const fnEndIdx = enclosing.nodeEndIndex;

    const enclosingVars = new Set([
        ...extractParamNamesFromHeader(enclosing.paramText || lines[enclosing.startLine - 1], lang),
        ...(root
            ? collectAstBeforeScopeVars(root, enclosing.nodeStartIndex, selStartIdx, lang)
            : collectDeclaredAndMutatedVars(beforeCode, lang).declared.map((d) => d.name)),
    ]);

    const selectedRefs = new Set(
        root
            ? collectAstIdentsInRange(root, selStartIdx, selEndIdx, lang)
            : collectIdentifiersInCode(selectedCode, lang),
    );
    const selectedInfo = root
        ? collectAstDeclaredAndMutatedInRange(root, selStartIdx, selEndIdx, lang)
        : collectDeclaredAndMutatedVars(selectedCode, lang);
    const afterRefs = new Set(
        root ? collectAstIdentsInRange(root, selEndIdx, fnEndIdx, lang) : collectIdentifiersInCode(afterCode, lang),
    );
    const afterInfo = root
        ? collectAstDeclaredAndMutatedInRange(root, selEndIdx, fnEndIdx, lang, { includeNestedBlocks: true })
        : collectDeclaredAndMutatedVars(afterCode, lang);
    const maskedSelected = maskCodePreservingLayout(selectedCode, lang);

    const params = [];
    for (const v of enclosingVars) {
        if (!selectedRefs.has(v) && !selectedInfo.mutSet.has(v)) continue;
        if (selectedInfo.declSet.has(v)) {
            const firstIdx = maskedSelected.search(new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(v)}(?![A-Za-z0-9_$])`));
            const declPrefix = selectedCode.slice(Math.max(0, firstIdx - 12), Math.max(0, firstIdx));
            if (/\b(?:const|let|var|local)\s+$/.test(declPrefix)) continue;
        }
        params.push(v);
    }

    const outputOrigin = new Map();
    for (const { name } of selectedInfo.declared) {
        if (afterRefs.has(name)) outputOrigin.set(name, "new");
    }
    for (const name of selectedInfo.mutated) {
        if (enclosingVars.has(name) && afterRefs.has(name) && !outputOrigin.has(name)) {
            outputOrigin.set(name, "existing");
        }
    }
    const outputs = [...outputOrigin.keys()];

    const needsAsync =
        enclosing.isAsync &&
        (root ? astHasAwaitInRange(root, selStartIdx, selEndIdx, lang) : /\bawait\b/.test(maskedSelected));
    const usesThis = lang === "js" && /\bthis\b/.test(maskedSelected);
    const usesPyReceiver =
        lang === "py" &&
        Boolean(enclosing.pySelfOrCls) &&
        new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(enclosing.pySelfOrCls)}(?![A-Za-z0-9_])`).test(maskedSelected);

    let hasEarlyReturn = false;
    let hasTailReturn = false;
    if (root) {
        const retInfo = astHasEarlyReturn(root, selStartIdx, selEndIdx, lang);
        hasEarlyReturn = retInfo.early;
        hasTailReturn = outputs.length === 0 && retInfo.hasTailReturn;
    } else {
        const nonEmptySel = selectedLines.map((l) => l.trim()).filter(Boolean);
        hasTailReturn =
            outputs.length === 0 && nonEmptySel.length > 0 && /^return\b/.test(nonEmptySel[nonEmptySel.length - 1]);
        const retMatches = maskedSelected.match(/\breturn\b/g) || [];
        hasEarlyReturn = retMatches.length > (hasTailReturn ? 1 : 0);
    }

    return {
        selectedLines,
        params,
        outputs,
        outputOrigin,
        afterInfo,
        needsAsync,
        usesThis,
        usesPyReceiver,
        hasTailReturn,
        hasEarlyReturn,
    };
}

function formatExtractedHelperLines({
    newName,
    lang,
    selectedLines,
    paramList,
    outputs,
    needsAsync,
    insertAsMethod,
    pySelfOrCls,
    helperBaseIndent,
    indentUnit,
}) {
    let minCols = Infinity;
    for (const l of selectedLines) {
        if (!l.trim()) continue;
        const m = /^([ \t]*)/.exec(l);
        if (m) minCols = Math.min(minCols, visualIndentWidth(m[1]));
    }
    if (!Number.isFinite(minCols)) minCols = 0;

    const bodyIndent = helperBaseIndent + indentUnit;
    const bodyLines = selectedLines.map((l) => (l.trim() ? bodyIndent + stripVisualIndent(l, minCols) : ""));
    if (outputs.length === 1) {
        bodyLines.push(`${bodyIndent}return ${outputs[0]}${lang === "js" ? ";" : ""}`);
    } else if (outputs.length > 1) {
        if (lang === "js") bodyLines.push(`${bodyIndent}return { ${outputs.join(", ")} };`);
        else if (lang === "py") bodyLines.push(`${bodyIndent}return (${outputs.join(", ")})`);
        else bodyLines.push(`${bodyIndent}return ${outputs.join(", ")}`);
    }

    if (lang === "py") {
        const asyncKw = needsAsync ? "async " : "";
        const fullParams =
            insertAsMethod && pySelfOrCls ? (paramList ? `${pySelfOrCls}, ${paramList}` : pySelfOrCls) : paramList;
        return [`${helperBaseIndent}${asyncKw}def ${newName}(${fullParams}):`, ...bodyLines, ""];
    }
    if (lang === "luau") {
        return [
            `${helperBaseIndent}local function ${newName}(${paramList})`,
            ...bodyLines,
            `${helperBaseIndent}end`,
            "",
        ];
    }
    const asyncKw = needsAsync ? "async " : "";
    const header = insertAsMethod
        ? `${helperBaseIndent}${asyncKw}${newName}(${paramList}) {`
        : `${helperBaseIndent}${asyncKw}function ${newName}(${paramList}) {`;
    return [header, ...bodyLines, `${helperBaseIndent}}`, ""];
}

function needsJsAsiSemicolon(prevLines, startLine) {
    for (let idx = startLine - 2; idx >= 0; idx--) {
        const t = prevLines[idx].trim();
        if (!t || t.startsWith("//")) continue;
        return !/[;{}:,]$/.test(t);
    }
    return false;
}

function formatExtractedCallLines({
    callExpr,
    callIndent,
    lang,
    hasTailReturn,
    outputs,
    outputOrigin,
    afterMutSet,
    needsAsiSemi = false,
}) {
    const semi = lang === "js" ? ";" : "";
    const asi = lang === "js" && needsAsiSemi ? ";" : "";
    if (hasTailReturn) return [`${callIndent}return ${callExpr}${semi}`];
    if (outputs.length === 0) return [`${callIndent}${callExpr}${semi}`];
    if (outputs.length === 1) {
        const v = outputs[0];
        if (outputOrigin.get(v) !== "new") return [`${callIndent}${v} = ${callExpr}${semi}`];
        if (lang === "js") return [`${callIndent}${afterMutSet.has(v) ? "let" : "const"} ${v} = ${callExpr};`];
        if (lang === "py") return [`${callIndent}${v} = ${callExpr}`];
        return [`${callIndent}local ${v} = ${callExpr}`];
    }
    const newOuts = outputs.filter((v) => outputOrigin.get(v) === "new");
    const existingOuts = outputs.filter((v) => outputOrigin.get(v) === "existing");
    if (lang === "py") return [`${callIndent}${outputs.join(", ")} = ${callExpr}`];
    if (lang === "js") {
        if (existingOuts.length === 0) {
            const anyMut = outputs.some((v) => afterMutSet.has(v));
            return [`${callIndent}${anyMut ? "let" : "const"} { ${outputs.join(", ")} } = ${callExpr};`];
        }
        if (newOuts.length === 0) return [`${callIndent}${asi}({ ${outputs.join(", ")} } = ${callExpr});`];
        return [`${callIndent}let ${newOuts.join(", ")};`, `${callIndent}({ ${outputs.join(", ")} } = ${callExpr});`];
    }
    if (existingOuts.length === 0) return [`${callIndent}local ${outputs.join(", ")} = ${callExpr}`];
    if (newOuts.length === 0) return [`${callIndent}${outputs.join(", ")} = ${callExpr}`];
    return [`${callIndent}local ${newOuts.join(", ")}`, `${callIndent}${outputs.join(", ")} = ${callExpr}`];
}

function parseExtractTarget(targetSpec) {
    const colon = targetSpec.lastIndexOf(":");
    if (colon <= 0) return { error: `Invalid extract target "${targetSpec}". Expected <file:Lx-Ly>.` };
    const rangePart = targetSpec.slice(colon + 1).trim();
    const rangeM = /^L?(\d+)(?:-L?(\d+))?$/i.exec(rangePart);
    if (!rangeM) return { error: `Invalid line range "${rangePart}" in "${targetSpec}". Expected Lx-Ly.` };
    const startLine = Number(rangeM[1]);
    const endLine = Number(rangeM[2] ?? startLine);
    if (startLine < 1 || endLine < startLine) return { error: `Invalid line range L${startLine}-L${endLine}.` };
    return { filePart: targetSpec.slice(0, colon).trim(), startLine, endLine };
}

function isNameTaken(root, content, name, lang) {
    if (root) return collectAstBindingNames(root, lang).has(name);
    return new RegExp(
        `(?<![A-Za-z0-9_$])(?:function\\*?|class|const|let|var|def|local\\s+function|local)\\s+${escapeRegExp(name)}\\b`,
    ).test(maskCodePreservingLayout(content, lang));
}

/** The lines of the new helper and of the call that takes the place of the selected lines. */
function formatExtraction(lines, startLine, newName, { enclosing, scope }, lang) {
    const indentUnit = detectIndentUnit(lines);
    const indentOf = (line) => (line === undefined ? indentUnit : /^[ \t]*/.exec(line)[0]);
    const insertAsMethod =
        enclosing.isMethod && ((lang === "js" && scope.usesThis) || (lang === "py" && scope.usesPyReceiver));
    const paramList = scope.params.join(", ");
    const helperLines = formatExtractedHelperLines({
        newName,
        lang,
        selectedLines: scope.selectedLines,
        paramList,
        outputs: scope.outputs,
        needsAsync: scope.needsAsync,
        insertAsMethod,
        pySelfOrCls: enclosing.pySelfOrCls,
        helperBaseIndent:
            insertAsMethod || enclosing.isInsideOuterFn ? indentOf(lines[enclosing.insertBeforeLine - 1]) : "",
        indentUnit,
    });
    const callee = insertAsMethod ? `${lang === "py" ? enclosing.pySelfOrCls : "this"}.${newName}` : newName;
    const callLines = formatExtractedCallLines({
        callExpr: `${scope.needsAsync ? "await " : ""}${callee}(${paramList})`,
        callIndent: indentOf(scope.selectedLines.find((l) => l.trim()) ?? ""),
        lang,
        hasTailReturn: scope.hasTailReturn,
        outputs: scope.outputs,
        outputOrigin: scope.outputOrigin,
        afterMutSet: scope.afterInfo.mutSet,
        needsAsiSemi: lang === "js" && needsJsAsiSemicolon(lines, startLine),
    });
    return { helperLines, callLines };
}

export async function runExtract(absRoot, realRoot, ctxDir, posArgs, opts) {
    const op = "extract";
    const newName = String(posArgs[1] || opts.name || opts.newName || "").trim();
    if (!VALID_IDENT_RE.test(newName)) {
        return { ok: false, op, error: `Invalid helper function name "${newName}".` };
    }
    const target = parseExtractTarget(String(posArgs[0] || opts.target || "").trim());
    if (target.error) return { ok: false, op, error: target.error };
    const { startLine, endLine } = target;

    const warnings = [];
    const fail = (error) => ({ ok: false, op, error, warnings });
    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts, warnings);
    const { rel, abs, error: fileError } = resolvePatchTargetFile(absRoot, realRoot, graph, target.filePart);
    if (fileError) return fail(fileError);

    const lang = langOfFile(rel);
    const originalBytes = readFileSync(abs);
    const { text: before, error: decodeError } = decodeStrictUtf8(originalBytes, rel);
    if (decodeError) return fail(decodeError);
    const { lines, eols } = splitLinesPreservingEols(before);
    const rangeLabel = `L${startLine}-L${endLine}`;
    if (endLine > lines.length) {
        return fail(`Range ${rangeLabel} out of bounds for ${rel} (${lines.length} lines).`);
    }

    await warmGrammars([abs]);
    const offsets = computeLineOffsets(before);
    const sel = { startLine, endLine, startIdx: offsets[startLine - 1], endIdx: offsets[endLine] ?? before.length };
    const analyze = (root) => {
        if (isNameTaken(root, before, newName, lang)) return { error: `Symbol "${newName}" already exists in ${rel}.` };
        const enclosing = findEnclosingFunctionInfo(root, before, startLine, endLine, lang, graph, rel);
        if (!enclosing) return { error: `Lines ${rangeLabel} in ${rel} are not inside an enclosing function.` };
        return { enclosing, scope: analyzeExtractScope({ root, lines, sel, enclosing, lang }) };
    };
    const analysis = withAst(rel, before, analyze) ?? analyze(null);
    if (analysis.error) return fail(analysis.error);
    const { enclosing, scope } = analysis;
    if (scope.hasEarlyReturn) {
        return fail(
            `Cannot extract ${rangeLabel} in ${rel}: region contains an early or conditional return statement that would alter control flow.`,
        );
    }

    const { helperLines, callLines } = formatExtraction(lines, startLine, newName, analysis, lang);
    const eol = before.includes("\r\n") ? "\r\n" : "\n";
    // Each untouched line keeps its own line end (RA-068), and the last line of the call takes the one it replaces.
    const nextLines = lines.map((line, i) => line + eols[i]);
    nextLines.splice(startLine - 1, endLine - startLine + 1, callLines.join(eol) + eols[endLine - 1]);
    nextLines.splice(enclosing.insertBeforeLine - 1, 0, ...helperLines.map((line) => line + eol));

    const summary = `extract ${rel}:${rangeLabel} -> ${newName}(${scope.params.join(", ")})${scope.outputs.length ? ` returning ${scope.outputs.join(", ")}` : ""}`;
    const extra = { file: rel, newName, params: scope.params, outputs: scope.outputs };
    const edit = { file: rel, abs, originalBytes, before, after: nextLines.join("") };
    return finalizeRefactorPlan(absRoot, ctxDir, op, [edit], warnings, summary, extra, opts);
}
