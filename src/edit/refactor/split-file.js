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
import { resolveSafeRepoFile, plural } from "../../util/spans.js";
import {
    JS_TS_EXT_RE,
    VALID_IDENT_RE,
    applyByteEdits,
    buildSpecifierVariants,
    collectImportAttributesClause,
    computeRelSpecifier,
    decodeStrictUtf8,
    expandLeadingDocComment,
    finalizeRefactorPlan,
    loadOrBuildGraph,
    maskCodePreservingLayout,
    normalizeRel,
    resolveNewRepoFile,
    withAst,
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

const eolOf = (text) => (text.includes("\r\n") ? "\r\n" : "\n");

const splitCommaList = (text) =>
    text
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

/** `[matching, others]` */
const partition = (list, test) => [list.filter(test), list.filter((x, i) => !test(x, i))];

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

/** Reads an import, or an export with a `from`. */
function parseImportStatementInfo(node, content) {
    const raw = content.slice(node.startIndex, node.endIndex);
    const srcNode = node.childForFieldName("source");
    const srcRaw = srcNode ? content.slice(srcNode.startIndex, srcNode.endIndex) : "";
    const clause = node.namedChildren.find((c) => c.type === "import_clause" || c.type === "export_clause");
    const partOfType = (type) => clause?.namedChildren.find((c) => c.type === type);
    return {
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        raw,
        spec: srcRaw.replace(/^["']|["']$/g, ""),
        quote: srcRaw[0] === "'" ? "'" : '"',
        isTypeOnly: /^(?:import|export)\s+type\b/.test(raw),
        attrs: collectImportAttributesClause(node, content),
        semi: raw.trimEnd().endsWith(";") ? ";" : "",
        sideEffect: !clause,
        defaultName: partOfType("identifier")?.text ?? null,
        namespaceName: partOfType("namespace_import")?.namedChildren.at(-1)?.text ?? null,
        named: (clause?.descendantsOfType(["import_specifier", "export_specifier"]) ?? []).map((x) => {
            const orig = (x.childForFieldName("name") ?? x.namedChild(0))?.text ?? "";
            return { orig, local: x.childForFieldName("alias")?.text || orig, text: x.text };
        }),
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

/** The name before `as` in the text of a specifier. */
const importedName = (specText) =>
    specText
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        .trim();

const isTsFile = (rel) => /\.[mc]?tsx?$/i.test(rel);

const namespaceWarning = (keyword, callerRel, spec) =>
    `Namespace ${keyword} in ${callerRel} from "${spec}" cannot be automatically split; verify references to moved symbols.`;

/** Finds the ESM statements of a caller in its syntax tree. */
function findSplitStatements(root, content, callerRel, matchSpecs, warnings) {
    const statements = [];
    for (const node of root.namedChildren) {
        const keyword = { import_statement: "import", export_statement: "export" }[node.type];
        if (!keyword || !node.childForFieldName("source")) continue;
        const info = parseImportStatementInfo(node, content);
        if (!matchSpecs.has(info.spec)) continue;
        if (info.namespaceName || (keyword === "export" && info.sideEffect)) {
            warnings.push(namespaceWarning(keyword, callerRel, info.spec));
            continue;
        }
        const lineStart = content.lastIndexOf("\n", node.startIndex - 1) + 1;
        statements.push({
            ...info,
            keyword,
            lead: "",
            indent: /^[ \t]*/.exec(content.slice(lineStart, node.startIndex))[0],
            typeMod: info.isTypeOnly ? " type" : "",
            canBecomeTypeOnly: isTsFile(callerRel),
        });
    }
    return statements;
}

/** Finds the ESM statements of a caller without a syntax tree. */
function findSplitStatementsInText(content, callerRel, matchSpecs, warnings) {
    const statements = [];
    const masked = maskCodePreservingLayout(content, "js");
    const esmRe =
        /(?:^|\n)([ \t]*)(import|export)(\s+type)?(\s+)((?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*)(\s+from\s+)(["'])([^"'\r\n]+)\7(\s+(?:with|assert)\s*\{[^}]*\})?([ \t]*;?)/g;
    for (const m of content.matchAll(esmRe)) {
        const [full, indent, keyword, typeMod = "", gap, clause, from, quote, spec, attrs = "", semi] = m;
        const startIndex = m.index + (full.startsWith("\n") ? 1 : 0);
        const kwStart = startIndex + indent.length;
        const fromStart = kwStart + keyword.length + typeMod.length + gap.length + clause.length;
        if (!masked.startsWith(keyword, kwStart)) continue;
        if (!/\bfrom\b/.test(masked.slice(fromStart, fromStart + from.length))) continue;
        if (!matchSpecs.has(spec)) continue;
        if (clause.startsWith("*")) {
            warnings.push(namespaceWarning(keyword, callerRel, spec));
            continue;
        }
        const braceStart = clause.indexOf("{");
        const names = splitCommaList(clause.slice(braceStart + 1, -1));
        statements.push({
            startIndex,
            endIndex: m.index + full.length,
            keyword,
            lead: indent,
            indent,
            typeMod,
            canBecomeTypeOnly: false,
            defaultName: clause.slice(0, braceStart).replace(/,\s*$/, "").trim(),
            named: names.map((text) => ({ orig: importedName(text), text })),
            quote,
            spec,
            attrs,
            semi,
        });
    }
    return statements;
}

/** Splits a statement into one for the names that stay and one for the moved names. Returns null when none moved. */
function buildSplitStatementEdit(stmt, callerRel, move, eol) {
    const { keyword, typeMod, quote, attrs, semi } = stmt;
    const [moved, stay] = partition(stmt.named, (n) => move.exportedNames.has(n.orig)).map((l) => l.map((n) => n.text));
    if (moved.length === 0) return null;
    const lines = [];
    if (stmt.defaultName || stay.length > 0) {
        const parts = [stmt.defaultName, stay.length > 0 && `{ ${stay.join(", ")} }`].filter(Boolean);
        lines.push(
            `${stmt.lead}${keyword}${typeMod} ${parts.join(", ")} from ${quote}${stmt.spec}${quote}${attrs}${semi}`,
        );
    }
    const becomesTypeOnly = stmt.canBecomeTypeOnly && moved.every((text) => move.typeNames.has(importedName(text)));
    const movedTypeMod = typeMod || (becomesTypeOnly ? " type" : "");
    const clause = formatTypedSpecList(moved, move.typeNames, isTsFile(callerRel), Boolean(movedTypeMod));
    const dstSpec = computeSplitDstSpecifier(callerRel, move.dstRel, stmt.spec);
    // The first line keeps the indentation that stands before the statement.
    const indent = lines.length > 0 ? stmt.indent : stmt.lead;
    lines.push(`${indent}${keyword}${movedTypeMod} ${clause} from ${quote}${dstSpec}${quote}${attrs}${semi}`);
    return { start: stmt.startIndex, end: stmt.endIndex, replacement: lines.join(eol) };
}

/** Splits `const { a, b } = require("...")` the same way. */
function buildSplitRequireEdits(content, callerRel, move, matchSpecs, eol) {
    const edits = [];
    const masked = maskCodePreservingLayout(content, "js");
    const cjsRe =
        /(?:^|\n)([ \t]*)(const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*(["'])([^"'\r\n]+)\4\s*\)([ \t]*;?)/g;
    for (const m of content.matchAll(cjsRe)) {
        const [full, indent, declKw, inner, quote, spec, semi] = m;
        const start = m.index + (full.startsWith("\n") ? 1 : 0);
        const end = m.index + full.length;
        const kwStart = start + indent.length;
        if (!masked.startsWith(declKw, kwStart) || !/\brequire\s*\(/.test(masked.slice(kwStart, end))) continue;
        if (!matchSpecs.has(spec)) continue;
        const [moved, stay] = partition(splitCommaList(inner), (text) =>
            move.exportedNames.has(text.split(/[:=]/)[0].trim()),
        );
        if (moved.length === 0) continue;
        const requireLine = (names, from) =>
            `${indent}${declKw} { ${names.join(", ")} } = require(${quote}${from}${quote})${semi}`;
        const lines = stay.length > 0 ? [requireLine(stay, spec)] : [];
        lines.push(requireLine(moved, computeSplitDstSpecifier(callerRel, move.dstRel, spec)));
        edits.push({ start, end, replacement: lines.join(eol) });
    }
    return edits;
}

function rewriteImporterForSplit(content, callerRel, move, warnings) {
    const matchSpecs = buildSpecifierVariants(callerRel, move.srcRel);
    const eol = eolOf(content);
    const parsed = withAst(callerRel, content, (root) =>
        findSplitStatements(root, content, callerRel, matchSpecs, warnings),
    );
    const statements = parsed ?? findSplitStatementsInText(content, callerRel, matchSpecs, warnings);
    const edits = statements.map((stmt) => buildSplitStatementEdit(stmt, callerRel, move, eol)).filter(Boolean);
    edits.push(...buildSplitRequireEdits(content, callerRel, move, matchSpecs, eol));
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
            : splitCommaList(String(opts.symbols))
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
            return { error: `Not found in ${srcRel}: ${missing.join(", ")}.` };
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

/** Finds out which names the two files need from each other after the move. */
function planSplit({ decls, otherTopNodes }, movedIdxSet, isPy) {
    const [movedDecls, stayDecls] = partition(decls, (_, i) => movedIdxSet.has(i));
    const namesOf = (list) => new Set(list.flatMap((d) => d.names));
    const refsOf = (list) => new Set(list.flatMap((d) => [...d.refs]));
    const movedNames = namesOf(movedDecls);
    const movedRefs = refsOf(movedDecls);
    const stayRefs = refsOf([...stayDecls, ...otherTopNodes]);
    // In JS, `default` stands for an export without a name.
    const usedNames = (names, refs) =>
        [...names].filter((name) => refs.has(name) && (isPy || name !== "default")).sort();
    return {
        movedDecls,
        stayDecls,
        movedNames,
        movedRefs,
        stayRefs,
        movedNeedsStay: usedNames(namesOf(stayDecls), movedRefs),
        stayNeedsMoved: usedNames(movedNames, stayRefs),
    };
}

const removalEdit = (content, node) => ({
    ...expandLineRemoval(content, node.startIndex, node.endIndex),
    replacement: "",
});

const tidyBlankLines = (text, eol) => text.replace(/(?:\r?\n){3,}/g, `${eol}${eol}`).replace(/^(?:\r?\n)+/, "");

const joinModule = (importLines, blocks, eol) =>
    [...(importLines.length > 0 ? [importLines.join(eol)] : []), ...blocks].join(`${eol}${eol}`) + eol;

/** `import { a, type B } from "./x";`, or `import type` when all names are types. */
function formatTypedStatement(keyword, names, typeNames, isTs, spec) {
    const allTypes = isTs && names.every((name) => typeNames.has(name));
    return `${keyword}${allTypes ? " type" : ""} ${formatTypedSpecList(names, typeNames, isTs, allTypes)} from "${spec}";`;
}

function buildSplitFileOutputs(
    { srcRel, dstRel, srcBefore, eol },
    { imports, decls },
    split,
    { rawSymbols, reexport },
) {
    const { movedDecls, stayDecls, movedNeedsStay, stayNeedsMoved } = split;
    const isTs = isTsFile(srcRel) || isTsFile(dstRel);

    const dstImports = imports
        .map((imp) => buildImportStatementForUsed(imp, split.movedRefs, srcRel, dstRel))
        .filter(Boolean);
    if (movedNeedsStay.length > 0) {
        const declTypes = new Set(decls.filter((d) => d.isTypeDecl).flatMap((d) => d.names));
        const srcSpec = computeRelSpecifier(dstRel, srcRel, true);
        dstImports.push(formatTypedStatement("import", movedNeedsStay, declTypes, isTs, srcSpec));
    }
    const exportedNames = new Set();
    const typeNames = new Set();
    const dstBlocks = movedDecls.map((d) => {
        const needsExport = d.names.some((nm) => stayNeedsMoved.includes(nm) || rawSymbols?.includes(nm));
        if (!d.exported && !needsExport) return d.text;
        for (const nm of d.names) {
            exportedNames.add(nm);
            if (d.isTypeDecl) typeNames.add(nm);
        }
        if (d.exported) return d.text;
        const leadComment = d.text.slice(0, d.nodeStartIndex - d.startIndex);
        return `${leadComment}export ${d.declText}`;
    });

    const srcEdits = movedDecls.map((d) => removalEdit(srcBefore, d));
    for (const d of stayDecls) {
        if (!d.exported && d.names.some((nm) => movedNeedsStay.includes(nm))) {
            srcEdits.push({ start: d.nodeStartIndex, end: d.nodeStartIndex, replacement: "export " });
        }
    }
    for (const imp of imports) {
        if (imp.sideEffect || importSignatureUnchanged(imp, split.stayRefs)) continue;
        const rebuilt = buildImportStatementForUsed(imp, split.stayRefs, srcRel, srcRel);
        srcEdits.push(
            rebuilt ? { start: imp.startIndex, end: imp.endIndex, replacement: rebuilt } : removalEdit(srcBefore, imp),
        );
    }

    let srcAfter = applyByteEdits(srcBefore, srcEdits);
    const dstSpec = computeRelSpecifier(srcRel, dstRel, true);
    if (stayNeedsMoved.length > 0) {
        const importLine = formatTypedStatement("import", stayNeedsMoved, typeNames, isTs, dstSpec) + eol;
        srcAfter = insertJsImportAfterShebangAndDirectives(srcAfter, importLine, eol);
    }
    const reexported = reexport ? [...exportedNames].filter((nm) => nm !== "default").sort() : [];
    if (reexported.length > 0) {
        const exportLine = formatTypedStatement("export", reexported, typeNames, isTs, dstSpec) + eol;
        srcAfter = srcAfter.replace(/(?:\r?\n)*$/, eol) + exportLine;
    }
    return {
        srcAfter: tidyBlankLines(srcAfter, eol),
        dstContent: joinModule(dstImports, dstBlocks, eol),
        exportedNames,
        typeNames,
    };
}

async function rewriteSplitCallers(graph, absRoot, realRoot, move, warnings) {
    const callerPlans = [];
    if (move.exportedNames.size === 0 || !graph?.nodes?.length) return callerPlans;

    const callers = new Set();
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const relOf = (id) => normalizeRel(nodeById.get(id)?.path || nodeById.get(id)?.file);
    for (const e of graph.edges ?? []) {
        if (relOf(e.target) !== move.srcRel) continue;
        const rel = relOf(e.source);
        if (rel !== move.srcRel && rel !== move.dstRel && JS_TS_EXT_RE.test(rel)) callers.add(rel);
    }

    await warmGrammars([...callers]);
    for (const callerRel of [...callers].sort()) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, callerRel, { noSymlinks: true });
        if (!safe) continue;
        const originalBytes = readFileSync(safe.realFile);
        const { text: before, error } = decodeStrictUtf8(originalBytes, callerRel);
        if (error) {
            warnings.push(`Skipped ${callerRel}: non-UTF-8 content.`);
            continue;
        }
        const after = rewriteImporterForSplit(before, callerRel, move, warnings);
        if (after !== before) callerPlans.push({ file: callerRel, abs: safe.realFile, originalBytes, before, after });
    }
    return callerPlans;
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

function buildPySplitFileOutputs({ srcRel, dstRel, srcBefore, eol }, { imports, allExports }, split) {
    const { movedDecls, movedRefs, stayRefs, movedNeedsStay, stayNeedsMoved } = split;

    const dstImports = [];
    for (const imp of imports) {
        const built = imp.isFuture
            ? { text: imp.raw }
            : imp.isWildcard
              ? rebasePyRelativeImport(imp.raw, srcRel, dstRel)
              : rebuildPartialPyImport(imp, movedRefs, srcRel, dstRel);
        if (built.error) return { error: built.error };
        if (built.text) dstImports.push(built.text);
    }
    if (movedNeedsStay.length > 0) {
        dstImports.push(`from ${computePyImportModule(dstRel, srcRel)} import ${movedNeedsStay.join(", ")}`);
    }

    const srcEdits = movedDecls.map((d) => removalEdit(srcBefore, d));
    for (const imp of imports) {
        if (imp.isFuture || imp.isWildcard || imp.boundNames.length === 0) continue;
        const { text } = rebuildPartialPyImport(imp, stayRefs, srcRel, srcRel);
        if (!text) srcEdits.push(removalEdit(srcBefore, imp));
        else if (text !== imp.raw) srcEdits.push({ start: imp.startIndex, end: imp.endIndex, replacement: text });
    }
    let srcAfter = tidyBlankLines(applyByteEdits(srcBefore, srcEdits), eol);
    const publicNames = movedDecls.flatMap((d) =>
        allExports ? d.names.filter((nm) => allExports.has(nm)) : d.exported ? d.names : [],
    );
    const reexported = [...new Set([...publicNames, ...stayNeedsMoved])].sort();
    if (reexported.length > 0) {
        const line = `from ${computePyImportModule(srcRel, dstRel)} import ${reexported.join(", ")}`;
        srcAfter = insertPyImportLine(srcAfter, line, eol);
    }
    if (srcAfter && !srcAfter.endsWith(eol)) srcAfter += eol;

    const dstBlocks = movedDecls.map((d) => d.text);
    return { srcAfter, dstContent: joinModule(dstImports, dstBlocks, eol) };
}

/** The new file, or an existing one that `overwrite` allows to replace. */
function resolveSplitDestination(absRoot, realRoot, srcRel, dstArg, overwrite) {
    const dst = resolveNewRepoFile(absRoot, realRoot, dstArg);
    if (dst.error) return dst;
    const { rel, abs } = dst;
    if (rel === srcRel) return { error: "Destination file cannot be the same as source file." };
    if (!tryLstatSync(abs)) return { rel, abs, before: "", isNewFile: true };
    if (!overwrite) return { error: `Destination file already exists: ${rel}` };
    const originalBytes = readFileSync(abs);
    const { text: before, error } = decodeStrictUtf8(originalBytes, rel);
    return error ? { error } : { rel, abs, originalBytes, before, isNewFile: false };
}

export async function runSplitFile(absRoot, realRoot, ctxDir, posArgs, opts) {
    const op = "split-file";
    const filePart = String(posArgs[0] || opts.file || "").trim();
    if (!filePart) return { ok: false, op, error: "split-file requires a source <file> argument." };

    const warnings = [];
    const fail = (error) => ({ ok: false, op, error, warnings });
    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts, warnings);
    const src = resolvePatchTargetFile(absRoot, realRoot, graph, filePart);
    if (src.error) return fail(src.error);
    const srcRel = src.rel;
    const isPy = PY_SPLIT_EXT_RE.test(srcRel);
    if (!JS_TS_EXT_RE.test(srcRel) && !isPy) {
        return fail(`split-file currently supports JS/TS and Python modules (got ${srcRel}).`);
    }

    const ext = extname(srcRel);
    const defaultDst = `${srcRel.slice(0, -ext.length)}${isPy ? "_extracted" : "-extracted"}${ext}`;
    const dstArg = String(opts.to || posArgs[1] || "").trim() || defaultDst;
    const dst = resolveSplitDestination(absRoot, realRoot, srcRel, dstArg, opts.overwrite);
    if (dst.error) return fail(dst.error);
    const dstRel = dst.rel;

    const originalBytes = readFileSync(src.abs);
    const { text: srcBefore, error: decodeError } = decodeStrictUtf8(originalBytes, srcRel);
    if (decodeError) return fail(decodeError);

    await warmGrammars([src.abs]);
    const topLevel = isPy ? parsePySplitFileTopLevel(srcRel, srcBefore) : parseSplitFileTopLevel(srcRel, srcBefore);
    if (!topLevel) return fail(`Failed to parse AST for ${srcRel}.`);
    if (topLevel.decls.length < 2) {
        return fail(`File ${srcRel} has fewer than 2 top-level declarations; nothing meaningful to split.`);
    }
    const { movedIdxSet, rawSymbols, error: selectError } = selectSplitDeclarations(topLevel.decls, opts, srcRel);
    if (selectError) return fail(selectError);

    const split = planSplit(topLevel, movedIdxSet, isPy);
    const { movedNeedsStay, stayNeedsMoved } = split;
    if (movedNeedsStay.length > 0 && stayNeedsMoved.length > 0) {
        warnings.push(
            `Bidirectional dependency between ${srcRel} (${movedNeedsStay.join(", ")}) and ${dstRel} (${stayNeedsMoved.join(", ")}) creates a circular import.`,
        );
    }
    const source = { srcRel, dstRel, srcBefore, eol: eolOf(srcBefore) };
    const built = isPy
        ? buildPySplitFileOutputs(source, topLevel, split)
        : buildSplitFileOutputs(source, topLevel, split, { rawSymbols, reexport: opts.reexport === true });
    if (built.error) return fail(built.error);

    const { exportedNames, typeNames } = built;
    const callerPlans = isPy
        ? []
        : await rewriteSplitCallers(graph, absRoot, realRoot, { srcRel, dstRel, exportedNames, typeNames }, warnings);
    const plannedRaw = [
        { file: srcRel, abs: src.abs, originalBytes, before: srcBefore, after: built.srcAfter },
        { ...dst, file: dstRel, after: built.dstContent },
        ...callerPlans,
    ];

    const movedSymbols = [...split.movedNames];
    const callersUpdated = callerPlans.length;
    const effect = isPy ? `re-exported in ${srcRel}` : `rewrote ${plural(callersUpdated, "importer")}`;
    const summary = `split-file ${srcRel} -> ${dstRel}: moved [${movedSymbols.join(", ")}], ${effect}`;
    const extra = { sourceFile: srcRel, destinationFile: dstRel, movedSymbols, callersUpdated };
    return finalizeRefactorPlan(absRoot, ctxDir, op, plannedRaw, warnings, summary, extra, opts);
}
