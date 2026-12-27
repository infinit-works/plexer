/**
 * Graph-aware `split-file` structural refactor (`src/edit/refactor/split-file.js`).
 */
import { readFileSync } from "node:fs";
import { basename, extname, posix } from "node:path";
import { parseAstSync } from "../../health/ast-slop.js";
import { warmGrammars } from "../../graph/grammars.js";
import { expandLineRemoval } from "../../health/autofix.js";
import { resolvePatchTargetFile } from "../patch.js";
import { tryLstatSync } from "../../util/fs.js";
import { toPosixPath } from "../../util/paths.js";
import { resolveSafeRepoFile } from "../../util/spans.js";
import {
    JS_TS_EXT_RE,
    VALID_IDENT_RE,
    applyByteEdits,
    buildSpecifierVariants,
    collectIdentifiersInCode,
    collectImportAttributesClause,
    computeDiffSummary,
    computeRelSpecifier,
    decodeStrictUtf8,
    expandLeadingDocComment,
    finalizeRefactorPlan,
    loadOrBuildGraph,
    maskCodePreservingLayout,
    normalizeRel,
    resolveNewRepoFile,
} from "./shared.js";

export { buildSpecifierVariants };

// ============================================================================
// OP 4: split-file <file>
// ============================================================================

const PY_SPLIT_EXT_RE = /\.pyi?$/i;
const DIRECTIVE_TEXT_RE = /^["']use\s+(?:strict|client|server)["']\s*;?$/;
const TYPE_DECL_NODE_TYPES = new Set(["type_alias_declaration", "interface_declaration"]);
const AST_IDENT_REF_TYPES = new Set([
    "identifier",
    "shorthand_property_identifier",
    "type_identifier",
    "jsx_identifier",
]);

function resolveRelativeImportTarget(fromFileRel, spec) {
    if (!spec || !spec.startsWith(".")) return null;
    const baseDir = posix.dirname(toPosixPath(fromFileRel));
    return posix.normalize(baseDir === "." ? spec : posix.join(baseDir, spec));
}

function rewriteRelativeSpecForNewDir(fromOldRel, fromNewRel, spec) {
    if (!spec || !spec.startsWith(".")) return spec;
    const target = resolveRelativeImportTarget(fromOldRel, spec);
    if (!target) return spec;
    const keepExt = /\.[a-z0-9]+$/i.test(spec);
    return computeRelSpecifier(fromNewRel, target, keepExt);
}

function collectPatternBoundIdentifiers(node, outNames) {
    if (!node) return;
    const stack = [node];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        const t = cur.type;
        if (t === "identifier" || t === "shorthand_property_identifier_pattern") {
            if (cur.text && VALID_IDENT_RE.test(cur.text)) outNames.push(cur.text);
            continue;
        }
        if (t === "assignment_pattern" || t === "object_assignment_pattern") {
            stack.push(cur.childForFieldName?.("left") ?? cur.namedChild(0));
            continue;
        }
        if (t === "pair_pattern") {
            stack.push(cur.childForFieldName?.("value"));
            continue;
        }
        if (t === "object_pattern" || t === "array_pattern" || t === "rest_pattern") {
            for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
        }
    }
}

/**
 * Collect identifier references from a Tree-sitter AST subtree, descending into
 * JS `template_substitution` and Python f-string `interpolation` nodes.
 */
function collectAstRefsInNode(rootNode, boundSet = null) {
    const refs = new Set();
    if (!rootNode) return refs;
    const stack = [rootNode];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        if (cur.type === "comment") continue;
        if (cur.type === "string" || cur.type === "template_string") {
            for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) {
                const ch = cur.namedChild(i);
                if (ch && (ch.type === "interpolation" || ch.type === "template_substitution")) stack.push(ch);
            }
            continue;
        }
        if (AST_IDENT_REF_TYPES.has(cur.type)) {
            const p = cur.parent;
            const isPropName =
                p &&
                (((p.type === "member_expression" || p.type === "optional_chain_expression") &&
                    p.childForFieldName?.("property")?.id === cur.id) ||
                    (p.type === "attribute" && p.childForFieldName?.("attribute")?.id === cur.id) ||
                    (p.type === "pair" && p.childForFieldName?.("key")?.id === cur.id) ||
                    (p.type === "keyword_argument" && p.childForFieldName?.("name")?.id === cur.id));
            if (!isPropName && cur.text && (!boundSet || !boundSet.has(cur.text))) refs.add(cur.text);
            continue;
        }
        for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
    }
    return refs;
}

function isExportDefaultNode(node) {
    if (!node || node.type !== "export_statement") return false;
    for (let i = 0; i < (node.childCount || 0); i++) {
        const ch = node.child(i);
        if (ch?.type === "default") return true;
        if (ch?.type === "declaration" || ch?.isNamed) {
            if (ch.type !== "export" && ch.type !== "default") break;
        }
    }
    return /^export\s+default\b/.test(node.text || "");
}

function extractTopLevelDeclInfo(node, content) {
    const isExport = node.type === "export_statement";
    const isDefault = isExport && isExportDefaultNode(node);
    const inner = isExport ? (node.childForFieldName?.("declaration") ?? node.childForFieldName?.("value")) : node;
    if (!inner) return null;

    const names = [];
    let isTypeDecl = TYPE_DECL_NODE_TYPES.has(inner.type);
    if (
        inner.type === "function_declaration" ||
        inner.type === "generator_function_declaration" ||
        inner.type === "class_declaration" ||
        inner.type === "type_alias_declaration" ||
        inner.type === "interface_declaration" ||
        inner.type === "enum_declaration"
    ) {
        const nm = inner.childForFieldName?.("name")?.text;
        if (nm) names.push(nm);
        else if (isDefault) names.push("default");
    } else if (inner.type === "lexical_declaration" || inner.type === "variable_declaration") {
        for (let i = 0, n = inner.namedChildCount || 0; i < n; i++) {
            const d = inner.namedChild(i);
            if (d?.type !== "variable_declarator") continue;
            const nmNode = d.childForFieldName?.("name");
            collectPatternBoundIdentifiers(nmNode, names);
        }
    } else if (isDefault && inner.type === "identifier" && inner.text) {
        names.push(inner.text);
        isTypeDecl = false;
    } else if (isDefault) {
        names.push("default");
    }
    if (names.length === 0) return null;

    const startIndex = expandLeadingDocComment(content, node.startIndex);
    const rawText = content.slice(startIndex, node.endIndex);
    const declText = content.slice(node.startIndex, node.endIndex);
    const boundSet = new Set(names);
    const refs = collectAstRefsInNode(node, boundSet);

    return {
        names,
        exported: isExport,
        isDefault,
        isTypeDecl,
        startIndex,
        nodeStartIndex: node.startIndex,
        endIndex: node.endIndex,
        text: rawText,
        declText,
        refs,
    };
}

function parseImportStatementInfo(node, content) {
    const raw = content.slice(node.startIndex, node.endIndex);
    const srcNode = node.childForFieldName?.("source");
    const srcRaw = srcNode ? content.slice(srcNode.startIndex, srcNode.endIndex) : "";
    const quote = srcRaw[0] === "'" ? "'" : '"';
    const spec = srcRaw.replace(/^["']|["']$/g, "");
    const isTypeOnly = /^import\s+type\b/.test(raw);
    const attrs = collectImportAttributesClause(node, content);
    const semi = raw.trimEnd().endsWith(";") ? ";" : "";

    let clause = null;
    for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
        if (node.namedChild(i)?.type === "import_clause") {
            clause = node.namedChild(i);
            break;
        }
    }
    if (!clause) {
        return {
            startIndex: node.startIndex,
            endIndex: node.endIndex,
            raw,
            spec,
            quote,
            isTypeOnly,
            attrs,
            semi,
            sideEffect: true,
            defaultName: null,
            namespaceName: null,
            named: [],
        };
    }

    let defaultName = null;
    let namespaceName = null;
    const named = [];
    const walk = (x) => {
        if (!x) return;
        // web-tree-sitter returns fresh wrappers on property access; compare `.id`!
        if (x.type === "identifier" && x.parent?.id === clause.id) defaultName = x.text;
        else if (x.type === "namespace_import") namespaceName = x.namedChild(x.namedChildCount - 1)?.text ?? null;
        else if (x.type === "import_specifier") {
            const orig = (x.childForFieldName?.("name") ?? x.namedChild(0))?.text ?? "";
            const alias = x.childForFieldName?.("alias")?.text ?? null;
            named.push({ orig, local: alias || orig, text: x.text });
        } else {
            for (let k = 0, c = x.namedChildCount || 0; k < c; k++) walk(x.namedChild(k));
        }
    };
    walk(clause);
    return {
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        raw,
        spec,
        quote,
        isTypeOnly,
        attrs,
        semi,
        sideEffect: false,
        defaultName,
        namespaceName,
        named,
    };
}

function buildImportStatementForUsed(imp, usedSet, fromOldRel, targetFileRel) {
    if (imp.sideEffect) return null;
    const parts = [];
    if (imp.defaultName && usedSet.has(imp.defaultName)) parts.push(imp.defaultName);
    if (imp.namespaceName && usedSet.has(imp.namespaceName)) parts.push(`* as ${imp.namespaceName}`);
    const keptNamed = imp.named.filter((n) => usedSet.has(n.local));
    if (keptNamed.length > 0) parts.push(`{ ${keptNamed.map((n) => n.text).join(", ")} }`);
    if (parts.length === 0) return null;
    const nextSpec =
        targetFileRel === fromOldRel ? imp.spec : rewriteRelativeSpecForNewDir(fromOldRel, targetFileRel, imp.spec);
    return `${imp.isTypeOnly ? "import type " : "import "}${parts.join(", ")} from ${imp.quote}${nextSpec}${imp.quote}${imp.attrs || ""}${imp.semi}`;
}

function importSignatureUnchanged(imp, usedSet) {
    const defKept = !imp.defaultName || usedSet.has(imp.defaultName);
    const nsKept = !imp.namespaceName || usedSet.has(imp.namespaceName);
    const allNamedKept = imp.named.every((n) => usedSet.has(n.local));
    return defKept && nsKept && allNamedKept;
}

function pickClusterDeclarations(decls) {
    if (decls.length < 2) return [];
    const nameToIdx = new Map();
    for (let i = 0; i < decls.length; i++) {
        for (const nm of decls[i].names) nameToIdx.set(nm, i);
    }
    const adj = Array.from({ length: decls.length }, () => new Set());
    for (let i = 0; i < decls.length; i++) {
        for (const ref of decls[i].refs) {
            const j = nameToIdx.get(ref);
            if (j !== undefined && j !== i) {
                adj[i].add(j);
                adj[j].add(i);
            }
        }
    }
    const visited = new Set();
    const components = [];
    for (let i = 0; i < decls.length; i++) {
        if (visited.has(i)) continue;
        const comp = [];
        const queue = [i];
        visited.add(i);
        while (queue.length > 0) {
            const u = queue.shift();
            comp.push(u);
            for (const v of adj[u]) {
                if (!visited.has(v)) {
                    visited.add(v);
                    queue.push(v);
                }
            }
        }
        comp.sort((a, b) => a - b);
        components.push(comp);
    }

    if (components.length >= 2) {
        const ranked = [...components].sort((a, b) => b.length - a.length || a[0] - b[0]);
        const secondary = ranked.slice(1).sort((a, b) => {
            const aExp = a.some((idx) => decls[idx].exported) ? 1 : 0;
            const bExp = b.some((idx) => decls[idx].exported) ? 1 : 0;
            return bExp - aExp || b.length - a.length || a[0] - b[0];
        });
        return secondary[0];
    }

    if (decls.length >= 4) {
        const start = Math.ceil(decls.length / 2);
        return Array.from({ length: decls.length - start }, (_, k) => start + k);
    }
    return [];
}

function formatTypedSpecList(specs, typeNameSet, isCallerTs, allTypeImport) {
    if (allTypeImport) return `{ ${specs.join(", ")} }`;
    if (!isCallerTs || !typeNameSet?.size) return `{ ${specs.join(", ")} }`;
    const rendered = specs.map((s) => {
        if (/^type\s+/.test(s)) return s;
        const origName = s.split(/\s+as\s+/)[0].trim();
        return typeNameSet.has(origName) ? `type ${s}` : s;
    });
    return `{ ${rendered.join(", ")} }`;
}

function computeSplitDstSpecifier(callerRel, dstRel, origSpec) {
    const keepExt = /\.[a-z0-9]+$/i.test(origSpec);
    let next = computeRelSpecifier(callerRel, dstRel, keepExt);
    if (/\.(?:ts|tsx|mts|cts)$/i.test(dstRel) && /\.[mc]?jsx?$/i.test(origSpec)) {
        next = computeRelSpecifier(callerRel, dstRel, true).replace(/\.([mc])?ts(x)?$/i, ".$1js$2");
    }
    return next;
}

function rewriteImporterForSplitAst(content, callerRel, srcRel, dstRel, movedExportedSet, movedTypeSet, warnings) {
    const parsed = parseAstSync(callerRel, content);
    if (!parsed?.root) return null;
    const matchSpecs = buildSpecifierVariants(callerRel, srcRel);
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const isCallerTs = /\.[mc]?tsx?$/i.test(callerRel);
    const specFor = (origSpec) => computeSplitDstSpecifier(callerRel, dstRel, origSpec);

    const edits = [];
    try {
        const root = parsed.root;
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node) continue;
            if (node.type === "import_statement" || node.type === "export_statement") {
                const srcNode = node.childForFieldName?.("source");
                if (!srcNode) continue;
                const srcRaw = content.slice(srcNode.startIndex, srcNode.endIndex);
                const quote = srcRaw[0] === "'" ? "'" : '"';
                const origSpec = srcRaw.slice(1, -1);
                if (!matchSpecs.has(origSpec)) continue;

                const rawStmt = content.slice(node.startIndex, node.endIndex);
                const lineStart = content.lastIndexOf("\n", node.startIndex - 1) + 1;
                const indent = /^[ \t]*/.exec(content.slice(lineStart, node.startIndex))?.[0] ?? "";
                const keyword = node.type === "export_statement" ? "export" : "import";
                const isTypeOnly = new RegExp(`^${keyword}\\s+type\\b`).test(rawStmt);
                const attrs = collectImportAttributesClause(node, content);
                const semi = rawStmt.trimEnd().endsWith(";") ? ";" : "";

                let defaultName = null;
                let nsClause = null;
                const specs = [];
                const clauseNode = node.namedChildren?.find(
                    (c) => c.type === "import_clause" || c.type === "export_clause",
                );
                if (node.type === "export_statement" && !clauseNode) {
                    warnings.push(
                        `Namespace export in ${callerRel} from "${origSpec}" cannot be automatically split; verify references to moved symbols.`,
                    );
                    continue;
                }
                if (clauseNode) {
                    const walk = (x) => {
                        if (!x) return;
                        if (x.type === "identifier" && x.parent?.id === clauseNode.id) defaultName = x.text;
                        else if (x.type === "namespace_import" || x.type === "namespace_export") nsClause = x;
                        else if (x.type === "import_specifier" || x.type === "export_specifier") {
                            const orig = (x.childForFieldName?.("name") ?? x.namedChild(0))?.text ?? "";
                            // Preserve exact specifier text including inline comments if adjacent
                            specs.push({ orig, text: content.slice(x.startIndex, x.endIndex) });
                        } else {
                            for (let k = 0, c = x.namedChildCount || 0; k < c; k++) walk(x.namedChild(k));
                        }
                    };
                    walk(clauseNode);
                }
                if (nsClause) {
                    warnings.push(
                        `Namespace ${keyword} in ${callerRel} from "${origSpec}" cannot be automatically split; verify references to moved symbols.`,
                    );
                    continue;
                }
                const movedSpecs = [];
                const staySpecs = [];
                for (const s of specs) {
                    if (movedExportedSet.has(s.orig)) movedSpecs.push(s.text);
                    else staySpecs.push(s.text);
                }
                if (movedSpecs.length === 0) continue;

                const dstSpec = specFor(origSpec);
                const typeMod = isTypeOnly ? " type" : "";
                const linesOut = [];
                if (defaultName || staySpecs.length > 0) {
                    const stayParts = [];
                    if (defaultName) stayParts.push(defaultName);
                    if (staySpecs.length > 0) stayParts.push(`{ ${staySpecs.join(", ")} }`);
                    linesOut.push(
                        `${keyword}${typeMod} ${stayParts.join(", ")} from ${quote}${origSpec}${quote}${attrs}${semi}`,
                    );
                }
                const allMovedAreTypes =
                    !isTypeOnly &&
                    movedSpecs.every((s) => {
                        const orig = s
                            .replace(/^type\s+/, "")
                            .split(/\s+as\s+/)[0]
                            .trim();
                        return movedTypeSet.has(orig);
                    });
                const movedClause =
                    allMovedAreTypes && isCallerTs
                        ? `{ ${movedSpecs.join(", ")} }`
                        : formatTypedSpecList(movedSpecs, movedTypeSet, isCallerTs, isTypeOnly);
                const movedTypeMod = isTypeOnly || (allMovedAreTypes && isCallerTs) ? " type" : "";
                linesOut.push(
                    `${indent}${keyword}${movedTypeMod} ${movedClause} from ${quote}${dstSpec}${quote}${attrs}${semi}`,
                );
                edits.push({ start: node.startIndex, end: node.endIndex, replacement: linesOut.join(eol) });
            }
        }
    } finally {
        parsed.root._tree?.delete?.();
    }

    // Also handle CJS destructured require via masked regex (AST doesn't always isolate all CJS forms simply)
    const masked = maskCodePreservingLayout(content, "js");
    const cjsRe =
        /(?:^|\n)([ \t]*)(const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*(["'])([^"'\r\n]+)\4\s*\)([ \t]*;?)/g;
    for (const m of content.matchAll(cjsRe)) {
        const full = m[0];
        const leadingNl = full.startsWith("\n") ? 1 : 0;
        const start = (m.index ?? 0) + leadingNl;
        const end = (m.index ?? 0) + full.length;
        const indent = m[1];
        const declKw = m[2];
        const inner = m[3];
        const quote = m[4];
        const origSpec = m[5];
        const semi = m[6] || "";
        const kwStart = start + indent.length;
        if (
            masked.slice(kwStart, kwStart + declKw.length) !== declKw ||
            !/\brequire\s*\(/.test(masked.slice(kwStart, end))
        )
            continue;
        if (!matchSpecs.has(origSpec)) continue;
        const specs = inner
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        const movedSpecs = [];
        const staySpecs = [];
        for (const s of specs) {
            const origName = s.split(/[:=]/)[0].trim();
            if (movedExportedSet.has(origName)) movedSpecs.push(s);
            else staySpecs.push(s);
        }
        if (movedSpecs.length === 0) continue;
        const dstSpec = specFor(origSpec);
        const linesOut = [];
        if (staySpecs.length > 0)
            linesOut.push(
                `${indent}${declKw} { ${staySpecs.join(", ")} } = require(${quote}${origSpec}${quote})${semi}`,
            );
        linesOut.push(`${indent}${declKw} { ${movedSpecs.join(", ")} } = require(${quote}${dstSpec}${quote})${semi}`);
        edits.push({ start, end, replacement: linesOut.join(eol) });
    }

    if (edits.length === 0) return content;
    return applyByteEdits(content, edits);
}

function rewriteImporterForSplit(content, callerRel, srcRel, dstRel, movedExportedSet, movedTypeSet, warnings) {
    const astResult = rewriteImporterForSplitAst(
        content,
        callerRel,
        srcRel,
        dstRel,
        movedExportedSet,
        movedTypeSet,
        warnings,
    );
    if (astResult !== null) return astResult;

    const matchSpecs = buildSpecifierVariants(callerRel, srcRel);
    const masked = maskCodePreservingLayout(content, "js");
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const isCallerTs = /\.[mc]?tsx?$/i.test(callerRel);
    const edits = [];

    const specFor = (origSpec) => computeSplitDstSpecifier(callerRel, dstRel, origSpec);

    const esmRe =
        /(?:^|\n)([ \t]*)(import|export)(\s+type)?(\s+)((?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*)(\s+from\s+)(["'])([^"'\r\n]+)\7(\s+(?:with|assert)\s*\{[^}]*\})?([ \t]*;?)/g;
    for (const m of content.matchAll(esmRe)) {
        const full = m[0];
        const leadingNl = full.startsWith("\n") ? 1 : 0;
        const start = (m.index ?? 0) + leadingNl;
        const end = (m.index ?? 0) + full.length;
        const indent = m[1];
        const keyword = m[2];
        const typeMod = m[3] || "";
        const clause = m[5].trim();
        const quote = m[7];
        const origSpec = m[8];
        const attrs = m[9] || "";
        const semi = m[10] || "";

        const kwStart = start + indent.length;
        const fromStart = kwStart + keyword.length + typeMod.length + m[4].length + m[5].length;
        if (
            masked.slice(kwStart, kwStart + keyword.length) !== keyword ||
            !/\bfrom\b/.test(masked.slice(fromStart, fromStart + m[6].length))
        ) {
            continue;
        }
        if (!matchSpecs.has(origSpec)) continue;
        if (clause.startsWith("*")) {
            warnings.push(
                `Namespace ${keyword} in ${callerRel} from "${origSpec}" cannot be automatically split; verify references to moved symbols.`,
            );
            continue;
        }

        const braceStart = clause.indexOf("{");
        const braceEnd = clause.lastIndexOf("}");
        if (braceStart < 0 || braceEnd < braceStart) continue;

        const defaultPart = clause.slice(0, braceStart).replace(/,\s*$/, "").trim();
        const innerSpecs = clause
            .slice(braceStart + 1, braceEnd)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);

        const movedSpecs = [];
        const staySpecs = [];
        for (const s of innerSpecs) {
            const origName = s
                .replace(/^type\s+/, "")
                .split(/\s+as\s+/)[0]
                .trim();
            if (movedExportedSet.has(origName)) movedSpecs.push(s);
            else staySpecs.push(s);
        }
        if (movedSpecs.length === 0) continue;

        const dstSpec = specFor(origSpec);
        const linesOut = [];
        if (defaultPart || staySpecs.length > 0) {
            const stayParts = [];
            if (defaultPart) stayParts.push(defaultPart);
            if (staySpecs.length > 0) stayParts.push(`{ ${staySpecs.join(", ")} }`);
            linesOut.push(
                `${indent}${keyword}${typeMod} ${stayParts.join(", ")} from ${quote}${origSpec}${quote}${attrs}${semi}`,
            );
        }
        const movedClause = formatTypedSpecList(movedSpecs, movedTypeSet, isCallerTs, Boolean(typeMod));
        linesOut.push(`${indent}${keyword}${typeMod} ${movedClause} from ${quote}${dstSpec}${quote}${attrs}${semi}`);
        edits.push({ start, end, replacement: linesOut.join(eol) });
    }

    if (edits.length === 0) return content;
    return applyByteEdits(content, edits);
}

function parseSplitFileTopLevel(srcRel, srcBefore) {
    const parsed = parseAstSync(srcRel, srcBefore);
    if (!parsed?.root) return null;
    const imports = [];
    const decls = [];
    const otherTopNodes = [];
    try {
        const root = parsed.root;
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node) continue;
            if (node.type === "import_statement") {
                imports.push(parseImportStatementInfo(node, srcBefore));
                continue;
            }
            if (node.type === "comment") continue;
            const info = extractTopLevelDeclInfo(node, srcBefore);
            if (info) decls.push(info);
            else {
                const text = srcBefore.slice(node.startIndex, node.endIndex).trim();
                const isDirective = node.type === "expression_statement" && DIRECTIVE_TEXT_RE.test(text);
                otherTopNodes.push({
                    startIndex: node.startIndex,
                    endIndex: node.endIndex,
                    isDirective,
                    refs: isDirective ? new Set() : collectAstRefsInNode(node),
                });
            }
        }
    } finally {
        parsed.root._tree?.delete?.();
    }
    return { imports, decls, otherTopNodes };
}

function selectSplitDeclarations(decls, opts, srcRel) {
    const rawSymbols = opts.symbols
        ? Array.isArray(opts.symbols)
            ? opts.symbols
            : String(opts.symbols)
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
        : null;

    let movedIdxSet;
    if (rawSymbols && rawSymbols.length > 0) {
        movedIdxSet = new Set();
        const foundNames = new Set();
        for (let i = 0; i < decls.length; i++) {
            if (decls[i].names.some((nm) => rawSymbols.includes(nm))) {
                movedIdxSet.add(i);
                for (const nm of decls[i].names) foundNames.add(nm);
            }
        }
        const missing = rawSymbols.filter((s) => !foundNames.has(s));
        if (missing.length > 0) {
            return { error: `Symbol(s) not found in ${srcRel}: ${missing.join(", ")}.` };
        }
    } else if (opts.byCluster) {
        const cluster = pickClusterDeclarations(decls);
        if (cluster.length === 0) {
            return { error: `Could not identify a separable symbol cluster in ${srcRel}.` };
        }
        movedIdxSet = new Set(cluster);
    } else {
        return { error: "split-file requires `symbols` (comma-separated) or `byCluster: true`." };
    }

    if (movedIdxSet.size === 0 || movedIdxSet.size >= decls.length) {
        return { error: `split-file must leave at least 1 declaration in ${srcRel} and move at least 1 declaration.` };
    }
    return { movedIdxSet, rawSymbols };
}

function insertJsImportAfterShebangAndDirectives(srcAfter, importLine, eol) {
    let cursor = 0;
    const sb = /^#![^\r\n]*(?:\r?\n|$)/.exec(srcAfter);
    if (sb) {
        cursor = sb[0].length;
        if (!sb[0].endsWith("\n")) {
            return sb[0] + eol + importLine + srcAfter.slice(cursor);
        }
    }
    while (cursor < srcAfter.length) {
        const rest = srcAfter.slice(cursor);
        const ws = /^[ \t]*\r?\n/.exec(rest);
        if (ws) {
            cursor += ws[0].length;
            continue;
        }
        const dir = /^[ \t]*["']use\s+(?:strict|client|server)["']\s*;?[ \t]*(?:\r?\n|$)/.exec(rest);
        if (dir) {
            cursor += dir[0].length;
            if (!dir[0].endsWith("\n")) {
                return srcAfter.slice(0, cursor) + eol + importLine + srcAfter.slice(cursor);
            }
            continue;
        }
        break;
    }
    return srcAfter.slice(0, cursor) + importLine + srcAfter.slice(cursor);
}

function buildSplitFileOutputs({
    srcRel,
    dstRel,
    srcBefore,
    eol,
    imports,
    decls,
    otherTopNodes,
    movedIdxSet,
    rawSymbols,
    warnings,
    opts,
}) {
    const movedDecls = decls.filter((_, i) => movedIdxSet.has(i));
    const stayDecls = decls.filter((_, i) => !movedIdxSet.has(i));

    const movedNameSet = new Set(movedDecls.flatMap((d) => d.names));
    const stayNameSet = new Set(stayDecls.flatMap((d) => d.names));
    const declTypeSet = new Set(decls.filter((d) => d.isTypeDecl).flatMap((d) => d.names));
    const isTsFile = /\.[mc]?tsx?$/i.test(srcRel) || /\.[mc]?tsx?$/i.test(dstRel);

    const movedRefsAll = new Set();
    for (const d of movedDecls) for (const r of d.refs) movedRefsAll.add(r);
    const stayRefsAll = new Set();
    for (const d of stayDecls) for (const r of d.refs) stayRefsAll.add(r);
    for (const node of otherTopNodes) {
        if (node.refs) for (const r of node.refs) stayRefsAll.add(r);
        else
            for (const r of collectIdentifiersInCode(srcBefore.slice(node.startIndex, node.endIndex), "js"))
                stayRefsAll.add(r);
    }

    const movedNeedsStay = [...stayNameSet].filter((nm) => movedRefsAll.has(nm) && nm !== "default").sort();
    const stayNeedsMoved = [...movedNameSet].filter((nm) => stayRefsAll.has(nm) && nm !== "default").sort();
    const stayNeedsMovedSet = new Set(stayNeedsMoved);
    const movedNeedsStaySet = new Set(movedNeedsStay);

    if (movedNeedsStay.length > 0 && stayNeedsMoved.length > 0) {
        warnings.push(
            `Bidirectional dependency between ${srcRel} (${movedNeedsStay.join(", ")}) and ${dstRel} (${stayNeedsMoved.join(", ")}) creates a circular import.`,
        );
    }

    const dstImportLines = [];
    for (const imp of imports) {
        const line = buildImportStatementForUsed(imp, movedRefsAll, srcRel, dstRel);
        if (line) dstImportLines.push(line);
    }
    if (movedNeedsStay.length > 0) {
        const srcSpecFromDst = computeRelSpecifier(dstRel, srcRel, true);
        const allTypes = isTsFile && movedNeedsStay.every((nm) => declTypeSet.has(nm));
        const kw = allTypes ? "import type" : "import";
        dstImportLines.push(
            `${kw} ${formatTypedSpecList(movedNeedsStay, declTypeSet, isTsFile, allTypes)} from "${srcSpecFromDst}";`,
        );
    }

    const movedExportedSet = new Set();
    const movedTypeSet = new Set();
    const dstDeclBlocks = [];
    for (const d of movedDecls) {
        const shouldExport =
            d.exported || d.names.some((nm) => stayNeedsMovedSet.has(nm) || (rawSymbols && rawSymbols.includes(nm)));
        if (shouldExport) {
            for (const nm of d.names) {
                movedExportedSet.add(nm);
                if (d.isTypeDecl) movedTypeSet.add(nm);
            }
            if (d.exported) {
                dstDeclBlocks.push(d.text);
            } else {
                const leadComment = d.text.slice(0, d.nodeStartIndex - d.startIndex);
                dstDeclBlocks.push(`${leadComment}export ${d.declText}`);
            }
        } else {
            dstDeclBlocks.push(d.text);
        }
    }

    const dstSections = [];
    if (dstImportLines.length > 0) dstSections.push(dstImportLines.join(eol));
    dstSections.push(dstDeclBlocks.join(`${eol}${eol}`));
    const dstContent = dstSections.join(`${eol}${eol}`) + eol;

    const srcEdits = [];
    for (const d of movedDecls) {
        srcEdits.push({ ...expandLineRemoval(srcBefore, d.startIndex, d.endIndex), replacement: "" });
    }
    for (const d of stayDecls) {
        if (!d.exported && d.names.some((nm) => movedNeedsStaySet.has(nm))) {
            srcEdits.push({ start: d.nodeStartIndex, end: d.nodeStartIndex, replacement: "export " });
        }
    }
    for (const imp of imports) {
        if (imp.sideEffect) continue;
        if (importSignatureUnchanged(imp, stayRefsAll)) continue;
        const rebuilt = buildImportStatementForUsed(imp, stayRefsAll, srcRel, srcRel);
        if (!rebuilt) {
            srcEdits.push({ ...expandLineRemoval(srcBefore, imp.startIndex, imp.endIndex), replacement: "" });
        } else {
            srcEdits.push({ start: imp.startIndex, end: imp.endIndex, replacement: rebuilt });
        }
    }

    let srcAfter = applyByteEdits(srcBefore, srcEdits);
    const dstSpecFromSrc = computeRelSpecifier(srcRel, dstRel, true);
    if (stayNeedsMoved.length > 0) {
        const allTypes = isTsFile && stayNeedsMoved.every((nm) => movedTypeSet.has(nm));
        const kw = allTypes ? "import type" : "import";
        const importLine = `${kw} ${formatTypedSpecList(stayNeedsMoved, movedTypeSet, isTsFile, allTypes)} from "${dstSpecFromSrc}";${eol}`;
        srcAfter = insertJsImportAfterShebangAndDirectives(srcAfter, importLine, eol);
    }
    if (opts?.reexport === true) {
        const reexpNames = [...movedExportedSet].filter((nm) => nm !== "default").sort();
        if (reexpNames.length > 0) {
            const allTypes = isTsFile && reexpNames.every((nm) => movedTypeSet.has(nm));
            const kw = allTypes ? "export type" : "export";
            const reexpLine = `${kw} ${formatTypedSpecList(reexpNames, movedTypeSet, isTsFile, allTypes)} from "${dstSpecFromSrc}";${eol}`;
            srcAfter = srcAfter.replace(/(?:\r?\n)*$/, eol) + reexpLine;
        }
    }
    const tripleEolRe = /(?:\r?\n){3,}/g;
    srcAfter = srcAfter.replace(tripleEolRe, `${eol}${eol}`).replace(/^(?:\r?\n)+/, "");

    return { srcAfter, dstContent, movedNameSet, movedExportedSet, movedTypeSet };
}

function rewriteSplitCallers({ graph, absRoot, realRoot, srcRel, dstRel, movedExportedSet, movedTypeSet, warnings }) {
    const callerPlans = [];
    if (movedExportedSet.size === 0 || !graph?.nodes?.length) return { callerPlans, callersUpdated: 0 };

    const callerCandidates = new Set();
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges ?? []) {
        const tgtRel = normalizeRel(nodeById.get(e.target)?.path || nodeById.get(e.target)?.file);
        if (tgtRel !== srcRel) continue;
        const fromRel = normalizeRel(nodeById.get(e.source)?.path || nodeById.get(e.source)?.file);
        if (fromRel && fromRel !== srcRel && fromRel !== dstRel && JS_TS_EXT_RE.test(fromRel)) {
            callerCandidates.add(fromRel);
        }
    }

    for (const callerRel of [...callerCandidates].sort()) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, callerRel, { noSymlinks: true });
        if (!safe) continue;
        const originalBytes = readFileSync(safe.realFile);
        const decoded = decodeStrictUtf8(originalBytes, callerRel);
        if (decoded.error) {
            warnings.push(`Skipped ${callerRel}: non-UTF-8 content.`);
            continue;
        }
        const before = decoded.text;
        const after = rewriteImporterForSplit(
            before,
            callerRel,
            srcRel,
            dstRel,
            movedExportedSet,
            movedTypeSet,
            warnings,
        );
        if (after !== before) {
            callerPlans.push({
                file: callerRel,
                abs: safe.realFile,
                originalBytes,
                before,
                after,
                diffSummary: computeDiffSummary(callerRel, before, after),
            });
        }
    }
    return { callerPlans, callersUpdated: callerPlans.length };
}

function extractPyImportBoundNames(node) {
    const names = [];
    const items = [];
    const walk = (x) => {
        if (!x) return;
        if (x.type === "aliased_import") {
            const alias = x.childForFieldName?.("alias")?.text;
            const name = x.childForFieldName?.("name")?.text;
            const bound = (alias || name || "").split(".")[0].trim();
            if (bound) {
                names.push(bound);
                items.push({ bound, text: x.text });
            }
            return;
        }
        if (x.type === "dotted_name") {
            const first = x.text.split(".")[0].trim();
            if (first) {
                names.push(first);
                items.push({ bound: first, text: x.text });
            }
            return;
        }
        if (x.type === "identifier" && x.text) {
            names.push(x.text);
            items.push({ bound: x.text, text: x.text });
            return;
        }
        for (let i = 0, n = x.namedChildCount || 0; i < n; i++) walk(x.namedChild(i));
    };
    if (node.type === "import_from_statement") {
        const modNode = node.childForFieldName?.("module_name");
        const moduleText = modNode?.text ?? "";
        for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
            const c = node.namedChild(i);
            // web-tree-sitter wrapper equality fails on `===`; compare `.id`!
            if (!c || (modNode && c.id === modNode.id) || c.type === "relative_import") continue;
            if (c.type === "wildcard_import") return { names: [], items: [], moduleText, isWildcard: true };
            walk(c);
        }
        return { names, items, moduleText, isWildcard: false };
    }
    for (let i = 0, n = node.namedChildCount || 0; i < n; i++) walk(node.namedChild(i));
    return { names, items, moduleText: "", isWildcard: false };
}

function parsePyImportInfo(node) {
    const raw = node.text ?? "";
    const isFuture = node.type === "future_import_statement" || /^from\s+__future__\s+import\b/.test(raw);
    const parsed = isFuture
        ? { names: [], items: [], moduleText: "", isWildcard: false }
        : extractPyImportBoundNames(node);
    return {
        nodeType: node.type,
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        raw,
        isFuture,
        isWildcard: parsed.isWildcard,
        moduleText: parsed.moduleText,
        items: parsed.items,
        boundNames: parsed.names,
    };
}

function extractPyTopLevelDeclInfo(node, content) {
    const inner =
        node.type === "decorated_definition"
            ? (node.childForFieldName?.("definition") ?? node.namedChild(node.namedChildCount - 1))
            : node;
    if (!inner) return null;
    const names = [];
    if (inner.type === "function_definition" || inner.type === "class_definition") {
        const nm = inner.childForFieldName?.("name")?.text;
        if (nm) names.push(nm);
    } else if (inner.type === "expression_statement") {
        const assign = inner.namedChild(0);
        if (assign?.type === "assignment") {
            const left = assign.childForFieldName?.("left");
            if (left?.type === "identifier" && left.text && left.text !== "__all__") names.push(left.text);
        }
    }
    if (names.length === 0) return null;
    const rawText = content.slice(node.startIndex, node.endIndex);
    const refs = collectAstRefsInNode(node, new Set(names));
    return {
        names,
        exported: !names[0].startsWith("_"),
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        text: rawText,
        refs,
    };
}

function extractPyAllExports(root) {
    if (!root) return null;
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const node = root.namedChild(i);
        if (node?.type !== "expression_statement") continue;
        const assign = node.namedChild(0);
        if (assign?.type !== "assignment") continue;
        const left = assign.childForFieldName?.("left");
        if (left?.type !== "identifier" || left.text !== "__all__") continue;
        const right = assign.childForFieldName?.("right");
        if (!right || (right.type !== "list" && right.type !== "tuple")) continue;
        const names = new Set();
        for (let j = 0, m = right.namedChildCount || 0; j < m; j++) {
            const el = right.namedChild(j);
            if (el?.type === "string") {
                const val = String(el.text || "").replace(/^["']|["']$/g, "");
                if (val) names.add(val);
            }
        }
        return names;
    }
    return null;
}

function parsePySplitFileTopLevel(srcRel, srcBefore) {
    const parsed = parseAstSync(srcRel, srcBefore);
    if (!parsed?.root) return null;
    const imports = [];
    const decls = [];
    const otherTopNodes = [];
    let allExports = null;
    try {
        const root = parsed.root;
        allExports = extractPyAllExports(root);
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node || node.type === "comment") continue;
            if (
                node.type === "import_statement" ||
                node.type === "import_from_statement" ||
                node.type === "future_import_statement"
            ) {
                imports.push(parsePyImportInfo(node));
                continue;
            }
            const info = extractPyTopLevelDeclInfo(node, srcBefore);
            if (info) decls.push(info);
            else
                otherTopNodes.push({
                    startIndex: node.startIndex,
                    endIndex: node.endIndex,
                    refs: collectAstRefsInNode(node),
                });
        }
    } finally {
        parsed.root._tree?.delete?.();
    }
    return { imports, decls, otherTopNodes, allExports };
}

function computePyImportModule(fromRel, targetRel) {
    const fromDir = posix.dirname(toPosixPath(fromRel));
    const targetDir = posix.dirname(toPosixPath(targetRel));
    const targetStem = basename(targetRel, extname(targetRel));
    if (fromDir === targetDir) return fromDir === "." ? targetStem : `.${targetStem}`;
    if (fromDir !== "." && targetDir !== ".") {
        const rel = posix.relative(fromDir, targetDir);
        const parts = rel.split("/").filter((p) => p && p !== ".");
        let upCount = 0;
        while (upCount < parts.length && parts[upCount] === "..") upCount++;
        const fromParts = fromDir.split("/");
        const rootOffset = /^(?:src|lib)$/i.test(fromParts[0]) ? 1 : 0;
        if (upCount < fromParts.length - rootOffset) {
            const downParts = parts.slice(upCount);
            const suffix = targetStem === "__init__" ? downParts : [...downParts, targetStem];
            return `${".".repeat(upCount + 1)}${suffix.join(".")}`;
        }
    }
    return toPosixPath(targetRel)
        .replace(/^(?:src|lib)\//i, "")
        .replace(/\.pyi?$/i, "")
        .replace(/\/__init__$/, "")
        .replace(/\//g, ".");
}

function rebasePyRelativeImport(raw, srcRel, dstRel) {
    const srcDir = posix.dirname(toPosixPath(srcRel));
    const dstDir = posix.dirname(toPosixPath(dstRel));
    if (srcDir === dstDir) return { text: raw, error: null };
    const m = /^(\s*from\s+)(\.+)([A-Za-z0-9_.]*)(\s+import\b[\s\S]*)$/.exec(raw);
    if (!m) return { text: raw, error: null };
    const [, prefix, dots, modTail, rest] = m;
    let baseDir = srcDir;
    for (let k = 1; k < dots.length; k++) {
        if (baseDir === "." || baseDir === "/" || baseDir === "") {
            return {
                text: null,
                error: `Relative Python import "${raw.trim()}" overflows above package/repository root when rebased from ${srcRel} to ${dstRel}.`,
            };
        }
        baseDir = posix.dirname(baseDir);
    }
    const tailRel = modTail ? modTail.replace(/\./g, "/") : "__init__";
    const resolvedTarget = baseDir === "." ? `${tailRel}.py` : `${baseDir}/${tailRel}.py`;
    return { text: `${prefix}${computePyImportModule(dstRel, resolvedTarget)}${rest}`, error: null };
}

function stripPyCommentAndStrings(line) {
    return maskCodePreservingLayout(line, "py");
}

function insertPyImportLine(content, importLine, eol) {
    const lines = content.split(/\r?\n/);
    let i = 0;
    if (lines[i]?.startsWith("#!")) i++;
    if (lines[i] && /^#.*coding[:=]/.test(lines[i])) i++;
    while (i < lines.length && (!lines[i].trim() || lines[i].trim().startsWith("#"))) i++;
    // Skip leading module docstring including prefixed forms (r""", u""", fr""", etc.)
    const docMatch = /^(?:[rRuUbBfF]{1,2})?("""|''')/.exec(lines[i]?.trim() || "");
    if (docMatch) {
        const q = docMatch[1];
        const firstRest = lines[i].trim().slice(docMatch[0].length);
        i++;
        if (!firstRest.includes(q)) {
            while (i < lines.length && !lines[i].includes(q)) i++;
            if (i < lines.length) i++;
        }
    }
    let insertAt = i;
    let parenDepth = 0;
    let contLine = false;
    while (i < lines.length) {
        const rawLine = lines[i];
        const codeOnly = stripPyCommentAndStrings(rawLine);
        const t = codeOnly.trim();
        if (parenDepth > 0 || contLine) {
            parenDepth += (codeOnly.match(/\(/g) || []).length - (codeOnly.match(/\)/g) || []).length;
            contLine = t.endsWith("\\");
            i++;
            insertAt = i;
            continue;
        }
        if (!t) {
            i++;
            continue;
        }
        if (/^(?:from\s+\S+\s+import|import\s+)/.test(t)) {
            parenDepth += (codeOnly.match(/\(/g) || []).length - (codeOnly.match(/\)/g) || []).length;
            contLine = t.endsWith("\\");
            i++;
            insertAt = i;
            continue;
        }
        break;
    }
    lines.splice(insertAt, 0, importLine);
    return lines.join(eol).replace(/(?:\r?\n){3,}/g, `${eol}${eol}`);
}

function rebuildPartialPyImport(imp, keepSet, srcRel, targetRel) {
    if (imp.isFuture || imp.isWildcard || imp.items.length === 0) return { text: imp.raw, error: null };
    const kept = imp.items.filter((it) => keepSet.has(it.bound));
    if (kept.length === 0) return { text: "", error: null };
    if (kept.length === imp.items.length) {
        return targetRel === srcRel
            ? { text: imp.raw, error: null }
            : rebasePyRelativeImport(imp.raw, srcRel, targetRel);
    }
    const baseText =
        imp.nodeType === "import_from_statement"
            ? `from ${imp.moduleText} import ${kept.map((it) => it.text).join(", ")}`
            : `import ${kept.map((it) => it.text).join(", ")}`;
    return targetRel === srcRel ? { text: baseText, error: null } : rebasePyRelativeImport(baseText, srcRel, targetRel);
}

function buildPySplitFileOutputs({
    srcRel,
    dstRel,
    srcBefore,
    eol,
    imports,
    decls,
    otherTopNodes,
    allExports,
    movedIdxSet,
    warnings,
    opts,
}) {
    const movedDecls = decls.filter((_, i) => movedIdxSet.has(i));
    const stayDecls = decls.filter((_, i) => !movedIdxSet.has(i));

    const movedNameSet = new Set(movedDecls.flatMap((d) => d.names));
    const stayNameSet = new Set(stayDecls.flatMap((d) => d.names));

    const movedRefsAll = new Set();
    for (const d of movedDecls) for (const r of d.refs) movedRefsAll.add(r);
    const stayRefsAll = new Set();
    for (const d of stayDecls) for (const r of d.refs) stayRefsAll.add(r);
    for (const node of otherTopNodes) {
        if (node.refs) for (const r of node.refs) stayRefsAll.add(r);
        else
            for (const r of collectIdentifiersInCode(srcBefore.slice(node.startIndex, node.endIndex), "py"))
                stayRefsAll.add(r);
    }

    const movedNeedsStay = [...stayNameSet].filter((nm) => movedRefsAll.has(nm)).sort();
    const stayNeedsMoved = [...movedNameSet].filter((nm) => stayRefsAll.has(nm)).sort();
    const movedExportedSet = new Set(
        movedDecls
            .filter((d) => (allExports ? d.names.some((nm) => allExports.has(nm)) : d.exported))
            .flatMap((d) => d.names)
            .filter((nm) => !allExports || allExports.has(nm)),
    );
    const reexportNames = [...new Set([...movedExportedSet, ...stayNeedsMoved])].sort();

    if (movedNeedsStay.length > 0 && stayNeedsMoved.length > 0) {
        const msg = `Bidirectional dependency between ${srcRel} (${movedNeedsStay.join(", ")}) and ${dstRel} (${stayNeedsMoved.join(", ")}) creates a circular import.`;
        warnings.push(msg);
    }

    const dstImportLines = [];
    for (const imp of imports) {
        if (imp.isFuture || imp.isWildcard) {
            const rebased = imp.isFuture
                ? { text: imp.raw, error: null }
                : rebasePyRelativeImport(imp.raw, srcRel, dstRel);
            if (rebased.error) return { error: rebased.error };
            dstImportLines.push(rebased.text);
        } else if (imp.boundNames.some((nm) => movedRefsAll.has(nm))) {
            const built = rebuildPartialPyImport(imp, movedRefsAll, srcRel, dstRel);
            if (built.error) return { error: built.error };
            if (built.text) dstImportLines.push(built.text);
        }
    }
    if (movedNeedsStay.length > 0) {
        dstImportLines.push(`from ${computePyImportModule(dstRel, srcRel)} import ${movedNeedsStay.join(", ")}`);
    }

    const dstSections = [];
    if (dstImportLines.length > 0) dstSections.push(dstImportLines.join(eol));
    dstSections.push(movedDecls.map((d) => d.text).join(`${eol}${eol}`));
    const dstContent = dstSections.join(`${eol}${eol}`) + eol;

    const srcEdits = [];
    for (const d of movedDecls) {
        srcEdits.push({ ...expandLineRemoval(srcBefore, d.startIndex, d.endIndex), replacement: "" });
    }
    for (const imp of imports) {
        if (imp.isFuture || imp.isWildcard || imp.boundNames.length === 0) continue;
        const rebuilt = rebuildPartialPyImport(imp, stayRefsAll, srcRel, srcRel);
        if (rebuilt.error) return { error: rebuilt.error };
        if (!rebuilt.text) {
            srcEdits.push({ ...expandLineRemoval(srcBefore, imp.startIndex, imp.endIndex), replacement: "" });
        } else if (rebuilt.text !== imp.raw) {
            srcEdits.push({ start: imp.startIndex, end: imp.endIndex, replacement: rebuilt.text });
        }
    }

    let srcAfter = applyByteEdits(srcBefore, srcEdits)
        .replace(/(?:\r?\n){3,}/g, `${eol}${eol}`)
        .replace(/^(?:\r?\n)+/, "");
    if (reexportNames.length > 0) {
        const reexportLine = `from ${computePyImportModule(srcRel, dstRel)} import ${reexportNames.join(", ")}`;
        srcAfter = insertPyImportLine(srcAfter, reexportLine, eol);
    }
    if (srcAfter && !srcAfter.endsWith(eol)) srcAfter += eol;

    return { srcAfter, dstContent, movedNameSet, movedExportedSet, movedTypeSet: new Set() };
}

export async function runSplitFile(absRoot, realRoot, ctxDir, posArgs, opts) {
    const filePart = String(posArgs[0] || opts.file || "").trim();
    if (!filePart) {
        return { ok: false, op: "split-file", error: "split-file requires a source <file> argument." };
    }

    const warnings = [];
    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts, warnings);
    const srcRes = resolvePatchTargetFile(absRoot, realRoot, graph, filePart);
    if (srcRes.error) return { ok: false, op: "split-file", error: srcRes.error, warnings };

    const srcRel = srcRes.rel;
    const srcAbs = srcRes.abs;
    const isPy = PY_SPLIT_EXT_RE.test(srcRel);
    if (!JS_TS_EXT_RE.test(srcRel) && !isPy) {
        return {
            ok: false,
            op: "split-file",
            error: `split-file currently supports JS/TS and Python modules (got ${srcRel}).`,
            warnings,
        };
    }

    const ext = extname(srcRel);
    const stem = basename(srcRel, ext);
    const srcDir = posix.dirname(toPosixPath(srcRel));
    const defaultDst =
        srcDir === "."
            ? `${stem}${isPy ? "_extracted" : "-extracted"}${ext}`
            : `${srcDir}/${stem}${isPy ? "_extracted" : "-extracted"}${ext}`;
    const toArg = String(opts.to || posArgs[1] || "").trim();
    const dstRes = resolveNewRepoFile(absRoot, realRoot, toArg || defaultDst);
    if (dstRes.error) return { ok: false, op: "split-file", error: dstRes.error, warnings };
    const dstRel = dstRes.rel;
    const dstAbs = dstRes.abs;

    if (dstRel === srcRel) {
        return { ok: false, op: "split-file", error: "Destination file cannot be the same as source file.", warnings };
    }
    const dstLst = tryLstatSync(dstAbs);
    const dstExisted = Boolean(dstLst);
    if (dstLst?.isSymbolicLink()) {
        return { ok: false, op: "split-file", error: `Refusing symlink destination path: ${dstRel}`, warnings };
    }
    if (dstLst && !dstLst.isFile()) {
        return { ok: false, op: "split-file", error: `Destination path is not a regular file: ${dstRel}`, warnings };
    }
    if (dstExisted && !opts.overwrite) {
        return { ok: false, op: "split-file", error: `Destination file already exists: ${dstRel}`, warnings };
    }

    let dstOriginalBytes = null;
    let dstBefore = "";
    if (dstExisted) {
        dstOriginalBytes = readFileSync(dstAbs);
        const dstDec = decodeStrictUtf8(dstOriginalBytes, dstRel);
        if (dstDec.error) return { ok: false, op: "split-file", error: dstDec.error, warnings };
        dstBefore = dstDec.text;
    }

    const srcOriginalBytes = readFileSync(srcAbs);
    const srcDec = decodeStrictUtf8(srcOriginalBytes, srcRel);
    if (srcDec.error) return { ok: false, op: "split-file", error: srcDec.error, warnings };
    const srcBefore = srcDec.text;
    const eol = srcBefore.includes("\r\n") ? "\r\n" : "\n";

    await warmGrammars([srcAbs]);
    const topLevel = isPy ? parsePySplitFileTopLevel(srcRel, srcBefore) : parseSplitFileTopLevel(srcRel, srcBefore);
    if (!topLevel) {
        return { ok: false, op: "split-file", error: `Failed to parse AST for ${srcRel}.`, warnings };
    }
    if (topLevel.decls.length < 2) {
        return {
            ok: false,
            op: "split-file",
            error: `File ${srcRel} has fewer than 2 top-level declarations; nothing meaningful to split.`,
            warnings,
        };
    }

    const sel = selectSplitDeclarations(topLevel.decls, opts, srcRel);
    if (sel.error) return { ok: false, op: "split-file", error: sel.error, warnings };

    const built = isPy
        ? buildPySplitFileOutputs({
              srcRel,
              dstRel,
              srcBefore,
              eol,
              imports: topLevel.imports,
              decls: topLevel.decls,
              otherTopNodes: topLevel.otherTopNodes,
              allExports: topLevel.allExports,
              movedIdxSet: sel.movedIdxSet,
              warnings,
              opts,
          })
        : buildSplitFileOutputs({
              srcRel,
              dstRel,
              srcBefore,
              eol,
              imports: topLevel.imports,
              decls: topLevel.decls,
              otherTopNodes: topLevel.otherTopNodes,
              movedIdxSet: sel.movedIdxSet,
              rawSymbols: sel.rawSymbols,
              warnings,
              opts,
          });
    if (built.error) return { ok: false, op: "split-file", error: built.error, warnings };
    const { srcAfter, dstContent, movedNameSet, movedExportedSet, movedTypeSet } = built;

    const { callerPlans, callersUpdated } = isPy
        ? { callerPlans: [], callersUpdated: 0 }
        : rewriteSplitCallers({
              graph,
              absRoot,
              realRoot,
              srcRel,
              dstRel,
              movedExportedSet,
              movedTypeSet,
              warnings,
          });

    const plannedRaw = [
        {
            file: srcRel,
            abs: srcAbs,
            originalBytes: srcOriginalBytes,
            before: srcBefore,
            after: srcAfter,
            diffSummary: computeDiffSummary(srcRel, srcBefore, srcAfter),
        },
        {
            file: dstRel,
            abs: dstAbs,
            ...(dstOriginalBytes ? { originalBytes: dstOriginalBytes } : {}),
            before: dstBefore,
            after: dstContent,
            isNewFile: !dstExisted,
            diffSummary: computeDiffSummary(dstRel, dstBefore, dstContent, !dstExisted),
        },
        ...callerPlans,
    ];

    const movedList = [...movedNameSet];
    const summary = isPy
        ? `split-file ${srcRel} -> ${dstRel}: moved [${movedList.join(", ")}], re-exported in ${srcRel}`
        : `split-file ${srcRel} -> ${dstRel}: moved [${movedList.join(", ")}], rewrote ${callersUpdated} importer(s)`;
    return finalizeRefactorPlan(
        absRoot,
        ctxDir,
        "split-file",
        plannedRaw,
        warnings,
        summary,
        { sourceFile: srcRel, destinationFile: dstRel, movedSymbols: movedList, callersUpdated },
        opts,
    );
}
