/**
 * Fixed-point `prune-dead` structural refactor (`src/edit/refactor/prune-dead.js`).
 */
import { readFileSync } from "node:fs";
import { parseAstSync } from "../../health/ast-slop.js";
import { warmGrammars } from "../../graph/grammars.js";
import { expandLineRemoval } from "../../health/autofix.js";
import { classifyZone } from "../../health/store.js";
import { isFileLikeNode, NON_CODE_FILE_NODE_KINDS } from "../../util/fs.js";
import { isTestPath } from "../../util/paths.js";
import { escapeRegExp, plural, resolveSafeRepoFile } from "../../util/spans.js";
import {
    CODE_EXT_RE,
    ENTRYPOINT_NAMES,
    ENTRYPOINT_PATH_RE,
    JS_TS_EXT_RE,
    PURE_INIT_NODE_TYPES,
    applyByteEdits,
    collectImportAttributesClause,
    computeDiffSummary,
    decodeStrictUtf8,
    expandLeadingDocComment,
    finalizeRefactorPlan,
    langOfFile,
    loadOrBuildGraph,
    normalizeRel,
} from "./shared.js";

// ============================================================================
// OP 3: prune-dead
// ============================================================================

const IMPURE_INIT_NODE_TYPES = new Set([
    "call_expression",
    "new_expression",
    "await_expression",
    "yield_expression",
    "update_expression",
    "assignment_expression",
    "augmented_assignment_expression",
    "tagged_template_expression",
    "ERROR",
]);

const AST_REF_IDENT_TYPES = new Set([
    "identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
    "type_identifier",
    "jsx_identifier",
]);

function isPureInitializer(node) {
    if (!node) return true;
    if (!PURE_INIT_NODE_TYPES.has(node.type)) return false;
    // Function expressions/arrows do not execute at declaration time.
    if (
        node.type === "arrow_function" ||
        node.type === "function_expression" ||
        node.type === "function" ||
        node.type === "generator_function"
    ) {
        return true;
    }
    const stack = [node];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        if (IMPURE_INIT_NODE_TYPES.has(cur.type)) return false;
        if (cur.type === "unary_expression") {
            const op = cur.childForFieldName?.("operator")?.text ?? "";
            if (op === "delete" || /^\s*delete\b/.test(cur.text || "")) return false;
        }
        // Do not descend into nested function bodies inside arrays/objects.
        if (
            cur.id !== node.id &&
            (cur.type === "arrow_function" ||
                cur.type === "function_expression" ||
                cur.type === "function" ||
                cur.type === "generator_function")
        ) {
            continue;
        }
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) {
            stack.push(cur.namedChild(i));
        }
    }
    return true;
}

function collectExportedNamesInContent(root, content) {
    const exported = new Set();
    if (root) {
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node) continue;
            if (node.type === "export_statement") {
                const text = content.slice(node.startIndex, node.endIndex);
                for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) exported.add(m[1]);
            }
        }
    }
    // Also detect CJS `module.exports = ...` and `exports.foo = ...`
    for (const m of content.matchAll(/\b(?:module\.exports|exports)\b[^\n;]{0,200}/g)) {
        for (const id of m[0].matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) exported.add(id[1]);
    }
    return exported;
}

function collectTopLevelPrivateDeclsForPrune(root, lang) {
    const decls = [];
    if (!root) return decls;
    if (lang === "js") {
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node) continue;
            if (node.type === "function_declaration" || node.type === "generator_function_declaration") {
                const nameNode = node.childForFieldName?.("name");
                if (nameNode?.type === "identifier" && nameNode.text) {
                    decls.push({
                        id: node.id,
                        name: nameNode.text,
                        kind: "function",
                        startIndex: node.startIndex,
                        endIndex: node.endIndex,
                    });
                }
            } else if (
                (node.type === "lexical_declaration" || node.type === "variable_declaration") &&
                node.namedChildCount === 1 &&
                node.namedChild(0)?.type === "variable_declarator"
            ) {
                const declarator = node.namedChild(0);
                const nameNode = declarator.childForFieldName?.("name");
                const valueNode = declarator.childForFieldName?.("value");
                if (nameNode?.type === "identifier" && nameNode.text && isPureInitializer(valueNode)) {
                    decls.push({
                        id: node.id,
                        name: nameNode.text,
                        kind: "variable",
                        startIndex: node.startIndex,
                        endIndex: node.endIndex,
                    });
                }
            }
        }
    } else if (lang === "py") {
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (node?.type === "function_definition") {
                const nameNode = node.childForFieldName?.("name");
                if (nameNode?.text && nameNode.text.startsWith("_") && !nameNode.text.startsWith("__")) {
                    decls.push({
                        id: node.id,
                        name: nameNode.text,
                        kind: "function",
                        startIndex: node.startIndex,
                        endIndex: node.endIndex,
                    });
                }
            }
        }
    }
    return decls;
}

/**
 * Collect identifier references directly from the Tree-sitter AST so regex literals,
 * template literal substitutions, and Python f-strings are never mis-masked.
 */
function collectAstIdentifierCounts(root, skipNodeIds = null, skipImportStatements = false) {
    const counts = new Map();
    const stringLiterals = new Set();
    if (!root) return { counts, stringLiterals };
    const stack = [root];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        if (skipNodeIds && skipNodeIds.has(cur.id)) continue;
        if (skipImportStatements && cur.type === "import_statement") continue;
        if (cur.type === "comment") continue;
        if (cur.type === "string" || cur.type === "string_fragment" || cur.type === "template_chars") {
            const txt = String(cur.text || "");
            if (cur.type === "string") {
                const stripped = txt
                    .replace(/^(?:[rRuUbBfF]{1,2})?(?:"""|'''|"|')/, "")
                    .replace(/(?:"""|'''|"|')$/, "");
                if (/^[A-Za-z_$][\w$]*$/.test(stripped)) stringLiterals.add(stripped);
            }
            // Still descend into Python f-string `interpolation` children inside `string` nodes!
            for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) {
                const ch = cur.namedChild(i);
                if (
                    ch &&
                    ch.type !== "string_content" &&
                    ch.type !== "string_start" &&
                    ch.type !== "string_end" &&
                    ch.type !== "escape_sequence"
                ) {
                    stack.push(ch);
                }
            }
            continue;
        }
        if (cur.type === "template_string") {
            for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) {
                const ch = cur.namedChild(i);
                if (ch && ch.type !== "string_fragment" && ch.type !== "escape_sequence") {
                    stack.push(ch);
                }
            }
            continue;
        }
        if (AST_REF_IDENT_TYPES.has(cur.type)) {
            const name = cur.text;
            if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
            continue;
        }
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) {
            stack.push(cur.namedChild(i));
        }
    }
    return { counts, stringLiterals };
}

function collectAstDynamicEval(root) {
    if (!root) return false;
    const stack = [root];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        if (cur.type === "call_expression") {
            const fn = cur.childForFieldName?.("function");
            if (fn?.type === "identifier" && fn.text === "eval") return true;
        } else if (cur.type === "new_expression") {
            const ctor = cur.childForFieldName?.("constructor");
            if (ctor?.type === "identifier" && ctor.text === "Function") return true;
        } else if (cur.type === "call") {
            const fn = cur.childForFieldName?.("function");
            if (fn?.type === "identifier" && (fn.text === "eval" || fn.text === "exec")) return true;
        }
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
    }
    return false;
}

function collectUnusedImportEditsForPrune(root, content, rel) {
    if (!root || !JS_TS_EXT_RE.test(rel)) return { edits: [], removedNames: [] };
    const importNodes = [];
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const node = root.namedChild(i);
        if (node?.type === "import_statement") importNodes.push(node);
    }
    if (importNodes.length === 0) return { edits: [], removedNames: [] };

    const { counts: refCounts } = collectAstIdentifierCounts(root, null, true);
    const isJsx = /\.[jt]sx$/i.test(rel);
    const isUsed = (name) => {
        if (!name) return true;
        if (isJsx && name === "React") return true;
        return (refCounts.get(name) ?? 0) > 0;
    };

    const edits = [];
    const removedNames = [];
    for (const node of importNodes) {
        let clause = null;
        for (let j = 0, m = node.namedChildCount || 0; j < m; j++) {
            if (node.namedChild(j)?.type === "import_clause") {
                clause = node.namedChild(j);
                break;
            }
        }
        if (!clause) continue; // side-effect import `import "./setup.js"`

        const namedSpecs = [];
        let defaultId = null;
        let namespaceNode = null;
        const walk = (x) => {
            if (!x) return;
            // web-tree-sitter returns fresh wrapper objects on property access; compare `.id`!
            if (x.type === "identifier" && x.parent?.id === clause.id) defaultId = x;
            else if (x.type === "namespace_import") namespaceNode = x;
            else if (x.type === "import_specifier") {
                const local =
                    (x.childForFieldName?.("alias") ?? x.childForFieldName?.("name") ?? x.namedChild(0))?.text ?? "";
                namedSpecs.push({ node: x, local });
            } else {
                for (let k = 0, c = x.namedChildCount || 0; k < c; k++) walk(x.namedChild(k));
            }
        };
        walk(clause);

        const defUnused = defaultId ? !isUsed(defaultId.text) : true;
        const nsName = namespaceNode ? namespaceNode.namedChild(namespaceNode.namedChildCount - 1)?.text : null;
        const nsUnused = namespaceNode ? !isUsed(nsName) : true;
        const keptSpecs = namedSpecs.filter((s) => isUsed(s.local));
        const droppedSpecs = namedSpecs.filter((s) => !isUsed(s.local));

        const anyRemoved = (defaultId && defUnused) || (namespaceNode && nsUnused) || droppedSpecs.length > 0;
        if (!anyRemoved) continue;

        if (defaultId && defUnused) removedNames.push(defaultId.text);
        if (namespaceNode && nsUnused && nsName) removedNames.push(nsName);
        for (const s of droppedSpecs) removedNames.push(s.local);

        if (defUnused && nsUnused && keptSpecs.length === 0) {
            edits.push({ ...expandLineRemoval(content, node.startIndex, node.endIndex), replacement: "" });
            continue;
        }
        const srcNode = node.childForFieldName?.("source");
        if (!srcNode) continue;
        const parts = [];
        if (defaultId && !defUnused) parts.push(defaultId.text);
        if (namespaceNode && !nsUnused) parts.push(namespaceNode.text);
        if (keptSpecs.length > 0) parts.push(`{ ${keptSpecs.map((s) => s.node.text).join(", ")} }`);
        const prefix = /^import\s+type\b/.test(node.text || "") ? "import type " : "import ";
        const attrs = collectImportAttributesClause(node, content);
        const semi = (node.text || "").trimEnd().endsWith(";") ? ";" : "";
        edits.push({
            start: node.startIndex,
            end: node.endIndex,
            replacement: `${prefix}${parts.join(", ")} from ${srcNode.text}${attrs}${semi}`,
        });
    }
    return { edits, removedNames };
}

function buildPruneDeadGraphIndex(graph) {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const symbolNodesByFileAndName = new Map();
    const externalIncomingByNodeId = new Map();

    for (const n of graph.nodes) {
        if (isFileLikeNode(n) || NON_CODE_FILE_NODE_KINDS.has(n.kind)) continue;
        const rel = normalizeRel(n.path || n.file);
        if (!rel || !n.name) continue;
        const key = `${rel}::${n.name}`;
        let list = symbolNodesByFileAndName.get(key);
        if (!list) symbolNodesByFileAndName.set(key, (list = []));
        list.push(n);
    }

    for (const e of graph.edges ?? []) {
        if (e.relation === "contains") continue;
        const src = nodeById.get(e.source);
        const tgt = nodeById.get(e.target);
        if (!src || !tgt) continue;
        const srcRel = normalizeRel(src.path || src.file);
        const tgtRel = normalizeRel(tgt.path || tgt.file);
        if (srcRel && tgtRel && srcRel !== tgtRel) {
            let set = externalIncomingByNodeId.get(e.target);
            if (!set) externalIncomingByNodeId.set(e.target, (set = new Set()));
            set.add(e.source);
        }
    }
    return { symbolNodesByFileAndName, externalIncomingByNodeId };
}

function collectPruneCandidateFiles(graph, absRoot, realRoot, prefixes) {
    const inScope = (rel) => prefixes.length === 0 || prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
    const candidateFiles = [];
    for (const n of graph.nodes) {
        if (n.kind !== "file") continue;
        const rel = normalizeRel(n.path || n.file);
        if (!rel || !CODE_EXT_RE.test(rel) || !inScope(rel)) continue;
        if (isTestPath(rel) || classifyZone(rel) === "test") continue;
        const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { noSymlinks: true });
        if (safe) candidateFiles.push({ rel, abs: safe.realFile });
    }
    candidateFiles.sort((a, b) => a.rel.localeCompare(b.rel));
    return candidateFiles;
}

function pruneDeadInSingleFile({ rel, current, iter, graphIndex, prunedSymbols, prunedImports, warnings }) {
    const lang = langOfFile(rel);
    let next = current;
    let changes = 0;

    const parsed1 = parseAstSync(rel, next);
    const symEdits = [];
    let skipDueToEval = false;
    try {
        if (parsed1?.root) {
            if (collectAstDynamicEval(parsed1.root)) {
                skipDueToEval = true;
                if (iter === 1) warnings.push(`Skipped ${rel}: contains dynamic eval/Function call.`);
            } else {
                const exportedNames = collectExportedNamesInContent(parsed1.root, next);
                const privDecls = collectTopLevelPrivateDeclsForPrune(parsed1.root, lang);
                const { counts: fullCounts, stringLiterals } = collectAstIdentifierCounts(parsed1.root);

                for (const d of privDecls) {
                    if (exportedNames.has(d.name)) continue;
                    if (ENTRYPOINT_NAMES.has(d.name) && (d.name === "main" || ENTRYPOINT_PATH_RE.test(rel))) continue;

                    const graphNodes = graphIndex.symbolNodesByFileAndName.get(`${rel}::${d.name}`) ?? [];
                    if (
                        graphNodes.some(
                            (gn) => gn.exported || (graphIndex.externalIncomingByNodeId.get(gn.id)?.size ?? 0) > 0,
                        )
                    ) {
                        continue;
                    }
                    if (stringLiterals.has(d.name) || new RegExp(`["'\`]${escapeRegExp(d.name)}["'\`]`).test(next))
                        continue;

                    // Count identifier occurrences outside the declaration node itself using AST counts.
                    const declIdSet = new Set([d.id]);
                    const { counts: allOutsideCounts } = collectAstIdentifierCounts(parsed1.root, declIdSet);
                    if ((allOutsideCounts.get(d.name) ?? 0) > 0) continue;
                    if ((fullCounts.get(d.name) ?? 0) === 0) continue;

                    const expandedStart = expandLeadingDocComment(next, d.startIndex);
                    symEdits.push({ ...expandLineRemoval(next, expandedStart, d.endIndex), replacement: "" });
                    prunedSymbols.push({ file: rel, symbol: d.name, kind: d.kind, iteration: iter });
                }
            }
        }
    } finally {
        parsed1?.root?._tree?.delete?.();
    }
    if (skipDueToEval) return { nextContent: current, changes: 0 };

    if (symEdits.length > 0) {
        next = applyByteEdits(next, symEdits);
        changes += symEdits.length;
    }

    const parsed2 = parseAstSync(rel, next);
    let impRes = { edits: [], removedNames: [] };
    try {
        if (parsed2?.root) {
            impRes = collectUnusedImportEditsForPrune(parsed2.root, next, rel);
        }
    } finally {
        parsed2?.root?._tree?.delete?.();
    }

    if (impRes.edits.length > 0) {
        next = applyByteEdits(next, impRes.edits);
        changes += impRes.edits.length;
        prunedImports.push({ file: rel, symbols: impRes.removedNames, iteration: iter });
    }

    return { nextContent: next, changes };
}

export async function runPruneDead(absRoot, realRoot, ctxDir, opts) {
    const warnings = [];
    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts, warnings);
    if (!graph?.nodes?.length) {
        return { ok: false, op: "prune-dead", error: "No plexer graph found. Run `plexer build` first.", warnings };
    }

    const rawMax = opts.maxIterations;
    const maxIterations =
        rawMax != null && Number.isFinite(Number(rawMax)) ? Math.max(0, Math.min(20, Math.floor(Number(rawMax)))) : 5;
    const prefixes = (Array.isArray(opts.in) ? opts.in : opts.in ? [opts.in] : [])
        .map((p) => normalizeRel(p).replace(/\/+$/, ""))
        .filter(Boolean);

    const graphIndex = buildPruneDeadGraphIndex(graph);
    const candidateFiles = collectPruneCandidateFiles(graph, absRoot, realRoot, prefixes);

    await warmGrammars(candidateFiles.map((f) => f.abs));

    const originalBytesByRel = new Map();
    const originalContents = new Map();
    const virtualContents = new Map();
    const activeFiles = [];
    for (const f of candidateFiles) {
        const buf = readFileSync(f.abs);
        const decoded = decodeStrictUtf8(buf, f.rel);
        if (decoded.error) {
            warnings.push(`Skipped ${f.rel}: non-UTF-8 or binary content.`);
            continue;
        }
        originalBytesByRel.set(f.rel, buf);
        originalContents.set(f.rel, decoded.text);
        virtualContents.set(f.rel, decoded.text);
        activeFiles.push(f);
    }

    const prunedSymbols = [];
    const prunedImports = [];
    let productiveIterations = 0;
    let worklist = activeFiles;

    for (let iter = 1; iter <= maxIterations && worklist.length > 0; iter++) {
        let iterChanges = 0;
        const nextWorklist = [];
        for (const f of worklist) {
            const { nextContent, changes } = pruneDeadInSingleFile({
                rel: f.rel,
                current: virtualContents.get(f.rel),
                iter,
                graphIndex,
                prunedSymbols,
                prunedImports,
                warnings,
            });
            if (changes > 0) {
                iterChanges += changes;
                virtualContents.set(f.rel, nextContent);
                nextWorklist.push(f);
            }
        }
        if (iterChanges === 0) break;
        productiveIterations = iter;
        worklist = nextWorklist;
    }

    const plannedRaw = [];
    for (const f of activeFiles) {
        const before = originalContents.get(f.rel);
        const after = virtualContents.get(f.rel);
        if (after !== before) {
            plannedRaw.push({
                file: f.rel,
                abs: f.abs,
                originalBytes: originalBytesByRel.get(f.rel),
                before,
                after,
                diffSummary: computeDiffSummary(f.rel, before, after),
            });
        }
    }

    const totalImpRemoved = prunedImports.reduce((acc, x) => acc + x.symbols.length, 0);
    const summary = !plannedRaw.length
        ? "nothing to remove"
        : `prune-dead removed ${plural(prunedSymbols.length, "unused symbol")} and ${plural(totalImpRemoved, "unused import")} from ${plural(plannedRaw.length, "file")}`;
    return finalizeRefactorPlan(
        absRoot,
        ctxDir,
        "prune-dead",
        plannedRaw,
        warnings,
        summary,
        { iterations: productiveIterations, prunedSymbols, prunedImports },
        opts,
    );
}
