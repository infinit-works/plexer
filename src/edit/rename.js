import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { ensureFreshGraph } from "../graph/refresh.js";
import { checkSyntaxDelta, findAstIdentifierRanges } from "../graph/ast-guard.js";
import { parseAstSync } from "../health/ast-slop.js";
import { warmGrammars } from "../graph/grammars.js";
import { fuseLspReferencesForSymbol } from "../lsp/fuse.js";
import { isFileLikeNode, tryLstatSync, tryRealpath, writeFileAtomic } from "../util/fs.js";
import { isArtifactNode, qualifiedName } from "../util/graph-types.js";
import { contextDirFor } from "../util/paths.js";
import {
    escapeRegExp,
    isOutsideRelativePath,
    resolveSafeRepoFile,
    spanRange,
    plural,
    computeLineStarts as computeLineOffsets,
    offsetToLine,
} from "../util/spans.js";
import {
    checkCasUnchanged,
    collectBarrelReexportChain,
    decodeStrictUtf8,
    fileMode,
    interfaceWarnings,
    maskCodePreservingLayout,
    normalizeRel,
    notifyLsp,
    runTestsAndMaybeRollback,
    scanBalancedBrace,
} from "./refactor/shared.js";

const IDENT_VALID_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CODE_RENAME_EXT_RE =
    /\.(?:[cm]?[jt]sx?|pyi?|luau?|go|rs|java|kt|kts|swift|c|cc|cpp|cxx|h|hh|hpp|hxx|rb|php|cs|dart|gd|ex|exs|erl|hrl|gleam|scala|zig|nim|ml|mli|hs|clj|cljs|cljc|sh|bash|zsh|sql|prisma|proto|gql|graphql|vue|svelte|astro)$/i;
const RENAME_CODE_RELATIONS = new Set([
    "calls",
    "imports",
    "reexports",
    "implements",
    "extends",
    "references",
    "overrides",
    "instantiates",
    "decorates",
    "schema_link",
]);
/** Here the index knows the types, so a use it has no link for belongs to something else. */
const TYPED_LANGUAGE_RE = /\.(?:go|rs|java|kt|cs|swift|dart|scala)$/;
const MEMBER_NODE_KINDS = new Set(["method", "property", "field", "member", "getter", "setter"]);

const isCodeRenamePath = (rel) => typeof rel === "string" && CODE_RENAME_EXT_RE.test(rel);

function findWordBoundaryRanges(text, targetName, filePath = "") {
    const masked = maskCodePreservingLayout(text, filePath);
    const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(targetName)}(?![A-Za-z0-9_$])`, "g");
    const ranges = [];
    let m;
    while ((m = re.exec(masked)) !== null) ranges.push({ startIndex: m.index, endIndex: m.index + targetName.length });
    return ranges;
}

function goPackageAliasFromSpec(explicitAlias, pkgPath) {
    if (explicitAlias) return explicitAlias === "_" || explicitAlias === "." ? null : explicitAlias;
    const parts = String(pkgPath || "")
        .replace(/\/+$/, "")
        .split("/")
        .filter(Boolean);
    if (parts.length === 0) return null;
    let candidate = parts[parts.length - 1];
    if (/^v\d+$/.test(candidate) && parts.length >= 2) candidate = parts[parts.length - 2];
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate) ? candidate : null;
}

function collectNamespaceAliases(sourceText, filePath = "") {
    const masked = maskCodePreservingLayout(sourceText, filePath);
    const aliases = new Set();
    for (const re of [
        /\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g,
        /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\s*\(/g,
        /\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\(/g,
    ]) {
        for (const m of masked.matchAll(re)) aliases.add(m[1]);
    }
    // Python: `import mod`, `import pkg.mod as alias`, `import a, b as c`
    for (const m of masked.matchAll(/^[ \t]*import\s+([^\n;]+)/gm)) {
        const rest = m[1].trim();
        if (!rest || /\bfrom\b/.test(rest)) continue;
        for (const part of rest.split(",")) {
            const pm = /^\s*([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(part);
            if (!pm) continue;
            const alias = pm[2] || pm[1].split(".").pop();
            if (alias) aliases.add(alias);
        }
    }
    // Go: `import "path/pkg"`, `import alias "path/pkg"`, and `import ( ... )` blocks (check raw with masked keyword)
    for (const m of sourceText.matchAll(/^[ \t]*import\s+(?:([A-Za-z_.][A-Za-z0-9_]*)\s+)?["`]([^"`\n]+)["`]/gm)) {
        if (!/\bimport\b/.test(masked.slice(m.index, m.index + 16))) continue;
        const alias = goPackageAliasFromSpec(m[1], m[2]);
        if (alias) aliases.add(alias);
    }
    for (const blk of sourceText.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
        if (!/\bimport\b/.test(masked.slice(blk.index, blk.index + 16))) continue;
        for (const m of blk[1].matchAll(/^[ \t]*(?:([A-Za-z_.][A-Za-z0-9_]*)\s+)?["`]([^"`\n]+)["`]/gm)) {
            const alias = goPackageAliasFromSpec(m[1], m[2]);
            if (alias) aliases.add(alias);
        }
    }
    return aliases;
}

function classifyPropertyOccurrence(masked, startIndex, endIndex, isDefFile, namespaceAliases) {
    const beforeSlice = masked.slice(Math.max(0, startIndex - 80), startIndex);
    if (/(?:\?\.|\.|->)\s*$/.test(beforeSlice)) {
        const owner = /([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\?\.|\.|->)\s*$/.exec(beforeSlice)?.[1];
        return (isDefFile && owner === "exports") || (owner && namespaceAliases.has(owner)) ? "rename" : "skip";
    }
    let prevIdx = startIndex - 1;
    while (prevIdx >= 0 && /\s/.test(masked[prevIdx])) prevIdx--;
    let nextIdx = endIndex;
    while (nextIdx < masked.length && /\s/.test(masked[nextIdx])) nextIdx++;
    const prevCh = prevIdx >= 0 ? masked[prevIdx] : "";
    const nextCh = nextIdx < masked.length ? masked[nextIdx] : "";
    if (prevCh !== "{" && prevCh !== ",") return "rename";

    const isExplicitKey = nextCh === ":" && masked[nextIdx + 1] !== ":";
    const isShorthandDefault = nextCh === "=" && masked[nextIdx + 1] !== "=";
    const isShorthandKey = nextCh === "}" || nextCh === ",";
    if (!isExplicitKey && !isShorthandKey && !isShorthandDefault) return "rename";

    const braceIdx = scanBalancedBrace(masked, prevIdx, -1);
    if (braceIdx < 0) return "rename";
    const beforeBrace = masked.slice(Math.max(0, braceIdx - 60), braceIdx).trimEnd();
    if (
        /(?:^|[;\n])\s*(?:import|export)\b(?:\s+type\b)?(?:\s+[A-Za-z_$][A-Za-z0-9_$]*\s*,)?\s*$/.test(beforeBrace) ||
        /\bmodule\.exports\s*=\s*$/.test(beforeBrace)
    )
        return "rename";

    // `() => { foo }` is an arrow function block body (labeled stmt if renamed!), NOT an object literal (RA-076).
    if (/=>\s*$/.test(beforeBrace)) return "rename";

    const closeIdx = scanBalancedBrace(masked, braceIdx + 1, 1);
    const afterClose = closeIdx >= 0 ? masked.slice(closeIdx + 1, Math.min(masked.length, closeIdx + 120)) : "";
    const isDecl = /\b(?:const|let|var)\s*$/.test(beforeBrace);
    if (isDecl && /^\s*=\s*require\s*\(/.test(afterClose)) return "rename";
    if (isExplicitKey || isShorthandDefault) return "skip";
    if (
        isDecl ||
        /^\s*=(?!=|>)/.test(afterClose) ||
        /^\s*(?::[^),=]*)?(?:=[^,)]*)?\s*\)\s*(?::[^{=]*?)?(?:=>|\{)/.test(afterClose)
    )
        return "skip";
    if (/\b(?:return|yield|await|default)\s*$/.test(beforeBrace) || /[=(,:?[&|!+\-*/]\s*$/.test(beforeBrace))
        return "shorthand";
    return "rename";
}

const CHAINED_SUBPROPERTY_MEMBER_RE =
    /\b(?:this|self)\s*(?:\?\.|\.|->|:)\s*[A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.|->|:)\s*[A-Za-z_$][\w$]*)*\s*(?:\?\.|\.|->|:)\s*$/;
const MEMBER_ACCESS_JS_RE = /(?:\?\.|\.|->|::)\s*$/;
const MEMBER_ACCESS_LUAU_RE = /(?:\?\.|\.|->|::|:)\s*$/;
const MEMBER_DECL_LINE_RE =
    /^\s*(?:(?:export\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+|override\s+|abstract\s+|virtual\s+|inline\s+|pub(?:\s*\([^)]*\))?\s+|local\s+)*(?:function\*?|def|fn|func|get|set)\s+)?/;

function isMethodDeclLineAt(sourceText, startIndex) {
    const lineStart = sourceText.lastIndexOf("\n", startIndex - 1) + 1;
    const prefixOnLine = sourceText.slice(lineStart, startIndex);
    return MEMBER_DECL_LINE_RE.test(prefixOnLine) && prefixOnLine.replace(MEMBER_DECL_LINE_RE, "").trim() === "";
}

function filterMemberRanges(sourceText, ranges, rel, renameCtx) {
    if (ranges.length === 0) return ranges;
    const isLuau = /\.luau?$/i.test(rel);
    const memberPrefixRe = isLuau ? MEMBER_ACCESS_LUAU_RE : MEMBER_ACCESS_JS_RE;
    const lineStarts = computeLineOffsets(sourceText);
    const lspLines = renameCtx.lspVerifiedLines?.get(rel);
    const verifiedLines = new Set([
        ...(renameCtx.defHeaderLinesByFile?.get(rel) ?? []),
        ...(renameCtx.memberEdgeLinesByFile?.get(rel) ?? []),
        ...(lspLines ?? []),
    ]);
    const uses = renameCtx.memberEdgeLinesByFile?.get(rel) ?? new Set();
    const usesOfOthers = renameCtx.otherEdgeLinesByFile?.get(rel) ?? new Set();
    const isDefFile = renameCtx.defFiles?.has(rel);
    const hasLspGroundTruth = Boolean(renameCtx.lspUsed && renameCtx.lspVerifiedLines?.size > 0);
    const declarations = declarationsIn(sourceText, ranges, rel, renameCtx.defNodes);
    const out = [];
    for (const r of ranges) {
        const line = offsetToLine(lineStarts, r.startIndex);
        const before = sourceText.slice(Math.max(0, r.startIndex - 96), r.startIndex);
        const isChainedSubprop = CHAINED_SUBPROPERTY_MEMBER_RE.test(before);
        const isMemberAccess = memberPrefixRe.test(before);
        const isDeclLine = isDefFile && isMethodDeclLineAt(sourceText, r.startIndex);

        if (declarations.has(r)) {
            out.push(r);
            continue;
        }
        if (lspLines?.has(line)) {
            if (isMemberAccess || isDeclLine || !isChainedSubprop) out.push(r);
            continue;
        }
        if (TYPED_LANGUAGE_RE.test(rel)) {
            const after = sourceText.slice(r.endIndex, r.endIndex + 3);
            // In Rust, `x.len` is a field, and `len::` a module.
            const isOtherKind =
                rel.endsWith(".rs") && !/^(?:\(|::<)/.test(after) && (/\.\s*$/.test(before) || after.startsWith("::"));
            if (isOtherKind && renameCtx.defNodes[0].kind === "method") continue;
            if (uses.has(line) && (isMemberAccess || r.isProp)) out.push(r);
            else if (isMemberAccess && !usesOfOthers.has(line)) renameCtx.leftAlone.push(`${rel}:L${line}`);
            continue;
        }
        if (verifiedLines.has(line)) {
            if (!isChainedSubprop && (isMemberAccess || isDeclLine)) out.push(r);
            continue;
        }
        if (isChainedSubprop) continue;
        // When LSP ground truth is available for this rename, do not speculatively rename unverified member calls
        // (RA-013).
        if (hasLspGroundTruth && !isDeclLine) continue;
        if (isMemberAccess || isDeclLine) out.push(r);
    }
    return out;
}

/** The range where the definition is declared. Its span can begin with decorators. */
function declarationRange(sourceText, lineStarts, ranges, node) {
    const span = spanRange(node.span);
    if (!span) return undefined;
    return ranges.find((r) => {
        const line = offsetToLine(lineStarts, r.startIndex);
        if (line === span.start) return true;
        if (line < span.start || line > span.end || !isMethodDeclLineAt(sourceText, r.startIndex)) return false;
        // A line of the body can look like a declaration: `run(x)`.
        const above = sourceText.slice(lineStarts[span.start - 1], lineStarts[line - 1]);
        return /^\s*(?:@|#\[)/.test(above) && !/^\s*(?:async\s+)?(?:def|fn|pub)\b|\{\s*$/m.test(above);
    });
}

const nodesIn = (nodes = [], rel) => nodes.filter((n) => normalizeRel(n.path || n.file) === rel);

/** Where those of the definitions that are in this file are declared. */
function declarationsIn(sourceText, ranges, rel, definitions) {
    const lineStarts = computeLineOffsets(sourceText);
    return new Set(nodesIn(definitions, rel).map((node) => declarationRange(sourceText, lineStarts, ranges, node)));
}

/**
 * The first line where `ranges` contradicts the index: the declaration or a use that would keep its name, or a use of
 * another definition with the name that would change.
 */
function lineAgainstIndex(sourceText, ranges, rel, oldSym, renameCtx) {
    const lineStarts = computeLineOffsets(sourceText);
    const lineOf = (r) => offsetToLine(lineStarts, r.startIndex);
    const changed = new Set(ranges.map(lineOf));
    const words = findWordBoundaryRanges(sourceText, oldSym, rel);
    for (const node of nodesIn(renameCtx.defNodes, rel)) {
        const declaration = declarationRange(sourceText, lineStarts, words, node);
        if (declaration && !changed.has(lineOf(declaration))) return lineOf(declaration);
    }
    if (renameCtx.isMemberRename && !TYPED_LANGUAGE_RE.test(rel)) return undefined;
    const uses = renameCtx.memberEdgeLinesByFile.get(rel) ?? new Set();
    const usesOfOthers = renameCtx.otherEdgeLinesByFile.get(rel) ?? new Set();
    const wordLines = new Set(words.map(lineOf));
    return (
        [...uses].find((line) => wordLines.has(line) && !changed.has(line)) ??
        [...usesOfOthers].find((line) => changed.has(line) && !uses.has(line))
    );
}

function filterPropertyRanges(
    sourceText,
    ranges,
    { isMemberRename, isDefFile, oldSym = "", newSym = "", rel = "", renameCtx = null },
) {
    if (ranges.length === 0) return ranges;
    if (isMemberRename) return renameCtx ? filterMemberRanges(sourceText, ranges, rel, renameCtx) : ranges;
    const masked = maskCodePreservingLayout(sourceText, rel);
    const aliases = collectNamespaceAliases(sourceText, rel);
    const members = declarationsIn(sourceText, ranges, rel, renameCtx?.sameNamedMembers);
    const declarations = declarationsIn(sourceText, ranges, rel, renameCtx?.defNodes);
    for (const { startIndex } of declarations.values().filter(Boolean)) {
        const owner = /([A-Za-z_]\w*)[.:]$/.exec(masked.slice(Math.max(0, startIndex - 80), startIndex));
        if (owner) aliases.add(owner[1]); // `function M.run()` in Luau
    }
    // `Self::run` and `A::run` are methods, when `A` has one with the name.
    const owners = new Set(["Self", ...(renameCtx?.sameNamedMembers ?? []).map((n) => n.owner)]);
    const out = [];
    for (const r of ranges) {
        if (members.has(r)) continue;
        if (declarations.has(r)) {
            out.push(r);
            continue;
        }
        const type = /([A-Za-z_]\w*)(?:::<[^;{}]*>)?::$/.exec(
            masked.slice(Math.max(0, r.startIndex - 96), r.startIndex),
        );
        if (type && owners.has(type[1])) continue;
        // The name of a field, as in `Options { run: 1 }`
        if (
            r.isProp &&
            /\.(?:rs|go)$/.test(rel) &&
            !/[.:]\s*$/.test(masked.slice(Math.max(0, r.startIndex - 8), r.startIndex))
        )
            continue;
        const action = classifyPropertyOccurrence(masked, r.startIndex, r.endIndex, isDefFile, aliases);
        if (action === "skip") continue;
        out.push(action === "shorthand" && oldSym && newSym ? { ...r, replacement: `${oldSym}: ${newSym}` } : r);
    }
    return out;
}

function applyRanges(sourceText, ranges, newName) {
    let out = sourceText;
    for (let i = ranges.length - 1; i >= 0; i--) {
        const r = ranges[i];
        out = out.slice(0, r.startIndex) + (r.replacement ?? newName) + out.slice(r.endIndex);
    }
    return out;
}

function fileImportsOrAccessesSymbol(sourceText, oldSym, rel = "") {
    const masked = maskCodePreservingLayout(sourceText, rel);
    const escaped = escapeRegExp(oldSym);
    const symWordRe = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
    const stmtRes = [
        /(?:^|[;\n])\s*(?:import|from|use|require)\b[^\n;]*(?:\{[^}]*\}[^\n;]*)?|(?:^|[;\n])\s*export\b[^\n;]*(?:\{[^}]*\}[^\n;]*)?\bfrom\b[^\n;]*/gm,
        /(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\s*\(/g,
    ];
    for (const re of stmtRes) for (const m of sourceText.matchAll(re)) if (symWordRe.test(m[0])) return true;
    for (const alias of collectNamespaceAliases(sourceText, rel)) {
        const escAlias = escapeRegExp(alias);
        if (new RegExp(`(?<![A-Za-z0-9_$])${escAlias}\\s*\\.\\s*${escaped}(?![A-Za-z0-9_$])`).test(masked)) return true;
        if (new RegExp(`(?<![A-Za-z0-9_$])${escAlias}\\s*:\\s*${escaped}\\s*\\(`).test(masked)) return true;
    }
    return false;
}

function addGraphEdgeCandidates(
    graph,
    defIds,
    defFiles,
    inScope,
    candidateFiles,
    directSymbolFiles,
    outOfScopeCallers,
) {
    const { nodeById, barrelIds, barrelFiles } = collectBarrelReexportChain(graph, defIds, defFiles, {
        excludeInterfaceDispatch: true,
    });
    for (const bf of barrelFiles) {
        if (defFiles.has(bf) || !isCodeRenamePath(bf)) continue;
        if (inScope(bf)) candidateFiles.add(bf);
        else outOfScopeCallers.add(bf);
    }
    for (const e of graph.edges ?? []) {
        if (
            !RENAME_CODE_RELATIONS.has(e.relation) ||
            e.confidence === "interface_dispatch" ||
            e.relation === "interface_dispatch"
        )
            continue;
        const fromNode = nodeById.get(e.source ?? e.from);
        if (!fromNode || isArtifactNode(fromNode)) continue;
        const fromRel = normalizeRel(fromNode.path || fromNode.file);
        if (!fromRel || !isCodeRenamePath(fromRel)) continue;
        const dstId = e.target ?? e.to;
        const toRel = normalizeRel(nodeById.get(dstId)?.path || nodeById.get(dstId)?.file);
        const hitsTarget = defIds.has(dstId) || barrelIds.has(dstId) || barrelFiles.has(toRel);
        if (!hitsTarget) continue;
        if (!inScope(fromRel)) {
            outOfScopeCallers.add(fromRel);
            continue;
        }
        candidateFiles.add(fromRel);
        if (defIds.has(dstId)) directSymbolFiles.add(fromRel);
    }
}

function isMemberDefinitionNode(n) {
    if (MEMBER_NODE_KINDS.has(String(n.kind || "").toLowerCase())) return true;
    if (n.owner) return true;
    const rawQual = String(qualifiedName(n) || "");
    if (!rawQual) return false;
    const symPart = rawQual.includes("#") ? rawQual.slice(rawQual.indexOf("#") + 1) : rawQual;
    // Ignore file-extension dots if `qualifiedName` returned a path without `#`.
    if (symPart === normalizeRel(n.path || n.file)) return false;
    return symPart.includes(".") || symPart.includes(":");
}

function parseRenameTargetSpec(rawOldName, absRoot = null, graph = null) {
    const raw = String(rawOldName || "").trim();
    const firstColon = raw.indexOf(":");
    const lastColon = raw.lastIndexOf(":");
    if (firstColon > 0 && firstColon !== lastColon && (absRoot || graph?.nodes?.length)) {
        let idx = firstColon;
        while (idx > 0 && idx < lastColon) {
            const candFile = normalizeRel(raw.slice(0, idx).trim());
            const onDisk =
                absRoot &&
                !isOutsideRelativePath(relative(absRoot, resolve(absRoot, candFile))) &&
                Boolean(tryLstatSync(resolve(absRoot, candFile)));
            const inGraph = graph?.nodes?.some((n) => {
                const p = normalizeRel(n.path || n.file);
                return p && (p === candFile || p.endsWith(`/${candFile}`));
            });
            if (onDisk || inGraph) {
                const symSpec = raw.slice(idx + 1).trim();
                return { raw, fileSpec: candFile, symSpec, oldSym: symSpec.split(/[.#:/]/).pop() || symSpec };
            }
            idx = raw.indexOf(":", idx + 1);
        }
    }
    const fileSpec = lastColon > 0 ? normalizeRel(raw.slice(0, lastColon)) : null;
    const symSpec = lastColon > 0 ? raw.slice(lastColon + 1).trim() : raw;
    return { raw, fileSpec, symSpec, oldSym: symSpec.split(/[.#]/).pop() || symSpec };
}

/** `Purse.total`, and for a function inside another one `outer.inner`. */
const pathInFile = (n) => /#([^~@]+)/.exec(n.id)?.[1] ?? (qualifiedName(n) || n.name);

function nodeMatchesRenameSpec(n, symSpec, oldSym) {
    if (n.name === symSpec || pathInFile(n) === symSpec) return true;
    const qual = qualifiedName(n);
    if (
        qual &&
        (qual === symSpec ||
            qual.endsWith(`.${symSpec}`) ||
            qual.endsWith(`:${symSpec}`) ||
            qual.endsWith(`#${symSpec}`))
    )
        return true;
    if (n.owner && (`${n.owner}.${n.name}` === symSpec || `${n.owner}:${n.name}` === symSpec)) return true;
    return !/[.#:]/g.test(symSpec) && (n.name === oldSym || qual.endsWith(`.${oldSym}`));
}

function collectRenameCandidates(graph, targetSpec, inScope) {
    const { fileSpec, symSpec, oldSym } = targetSpec;
    const allCodeDefs = graph.nodes.filter((n) => {
        if (isFileLikeNode(n) || isArtifactNode(n)) return false;
        const rel = normalizeRel(n.path || n.file);
        return isCodeRenamePath(rel) && inScope(rel) && nodeMatchesRenameSpec(n, symSpec, oldSym);
    });
    const named = fileSpec
        ? allCodeDefs.filter((n) => {
              const rel = normalizeRel(n.path || n.file);
              return rel === fileSpec || rel.endsWith(`/${fileSpec}`);
          })
        : allCodeDefs;
    // In `mux.go:handler`, a function of the file comes before a method or field with that name.
    const exact = fileSpec ? named.filter((n) => pathInFile(n) === symSpec) : [];
    const defNodes = exact.length ? exact : named;
    if (defNodes.length === 0) {
        return {
            errorRes: {
                ok: false,
                error: fileSpec ? `no symbol "${symSpec}" in "${fileSpec}"` : `no symbol "${symSpec}" in the index`,
            },
        };
    }
    if (defNodes.length > 1) {
        const distinct = new Set(defNodes.map((n) => `${normalizeRel(n.path || n.file)}::${pathInFile(n)}`));
        if (!fileSpec || distinct.size > 1) {
            const candidates = defNodes.map((n) => ({
                file: normalizeRel(n.path || n.file),
                name: pathInFile(n),
                kind: n.kind,
                span: n.span || null,
            }));
            const list = candidates
                .slice(0, 12)
                .map((c) => `  - ${c.file}:${c.name} (${c.kind}${c.span ? ` ${c.span}` : ""})`)
                .join("\n");
            const tail = candidates.length > 12 ? `\n  ... (+${candidates.length - 12} more)` : "";
            return {
                errorRes: {
                    ok: false,
                    ambiguous: true,
                    candidates,
                    error: `"${fileSpec ? `${fileSpec}:${symSpec}` : symSpec}" is the name of ${defNodes.length} definitions. Name one of them:\n${list}${tail}`,
                },
            };
        }
    }
    const defIds = new Set(defNodes.map((n) => n.id));
    const defFiles = new Set(defNodes.map((n) => normalizeRel(n.path || n.file)));
    const candidateFiles = new Set(defFiles);
    const directSymbolFiles = new Set(defFiles);
    const outOfScopeCallers = new Set();
    const defHeaderLinesByFile = new Map();
    for (const n of defNodes) {
        const rel = normalizeRel(n.path || n.file);
        const m = /^L?(\d+)/.exec(String(n.span || ""));
        if (rel && m) {
            if (!defHeaderLinesByFile.has(rel)) defHeaderLinesByFile.set(rel, new Set());
            defHeaderLinesByFile.get(rel).add(Number(m[1]));
        }
    }
    const sameNamedMembers = graph.nodes.filter(
        (n) => n.name === oldSym && !defIds.has(n.id) && isMemberDefinitionNode(n),
    );
    const memberEdgeLinesByFile = new Map();
    const otherEdgeLinesByFile = new Map();
    const otherIds = new Set(graph.nodes.filter((n) => n.name === oldSym && !defIds.has(n.id)).map((n) => n.id));
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges ?? []) {
        if (
            !RENAME_CODE_RELATIONS.has(e.relation) ||
            e.confidence === "interface_dispatch" ||
            e.relation === "interface_dispatch"
        )
            continue;
        const isOurs = defIds.has(e.target ?? e.to);
        if (!isOurs && !otherIds.has(e.target ?? e.to)) continue;
        const linesByFile = isOurs ? memberEdgeLinesByFile : otherEdgeLinesByFile;
        const fromNode = nodeById.get(e.source ?? e.from);
        const fromRel = normalizeRel(fromNode?.path || fromNode?.file);
        if (!fromRel || !Array.isArray(e.sites) || !e.sites.length) continue;
        if (!linesByFile.has(fromRel)) linesByFile.set(fromRel, new Set());
        for (const s of e.sites) {
            const ln = Number(s);
            if (Number.isInteger(ln) && ln > 0) linesByFile.get(fromRel).add(ln);
        }
    }
    addGraphEdgeCandidates(graph, defIds, defFiles, inScope, candidateFiles, directSymbolFiles, outOfScopeCallers);
    return {
        defNodes,
        candidateFiles,
        defFiles,
        directSymbolFiles,
        outOfScopeCallers,
        defHeaderLinesByFile,
        memberEdgeLinesByFile,
        otherEdgeLinesByFile,
        sameNamedMembers,
        leftAlone: [],
        isMemberRename: defNodes.some(isMemberDefinitionNode),
        lspUsed: false,
    };
}

function collectAstTopLevelDeclNames(root) {
    const names = new Set();
    if (!root) return names;
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        let node = root.namedChild(i);
        if (!node) continue;
        if (node.type === "export_statement") node = node.childForFieldName?.("declaration") ?? node;
        if (node.type === "decorated_definition") node = node.childForFieldName?.("definition") ?? node;
        const t = node.type;
        if (
            t === "function_declaration" ||
            t === "generator_function_declaration" ||
            t === "class_declaration" ||
            t === "type_alias_declaration" ||
            t === "interface_declaration" ||
            t === "enum_declaration" ||
            t === "function_definition" ||
            t === "class_definition" ||
            t === "function_item" ||
            t === "local_function"
        ) {
            const nm = node.childForFieldName?.("name");
            if (nm?.text) names.add(nm.text);
        } else if (t === "lexical_declaration" || t === "variable_declaration") {
            for (let j = 0; j < (node.namedChildCount || 0); j++) {
                const d = node.namedChild(j);
                if (d?.type === "variable_declarator") {
                    const nm = d.childForFieldName?.("name");
                    if (nm?.type === "identifier" && nm.text) names.add(nm.text);
                } else if (d?.type === "assignment_statement") {
                    const vl = d.namedChild(0);
                    for (let k = 0; k < (vl?.namedChildCount || 0); k++) {
                        const vn = vl.namedChild(k);
                        if (vn?.type === "identifier" && vn.text) names.add(vn.text);
                    }
                }
            }
        } else if (t === "import_statement" || t === "import_declaration" || t === "import_from_statement") {
            const walkImp = (x) => {
                if (!x) return;
                if (x.type === "import_specifier" || x.type === "aliased_import") {
                    const bound = x.childForFieldName?.("alias") ?? x.childForFieldName?.("name") ?? x.namedChild(0);
                    if (bound?.text) names.add(bound.text.split(".")[0]);
                    return;
                }
                if (x.type === "namespace_import") {
                    const nm = x.namedChild(x.namedChildCount - 1);
                    if (nm?.text) names.add(nm.text);
                    return;
                }
                if (x.type === "import_clause") {
                    for (let k = 0; k < (x.namedChildCount || 0); k++) {
                        const ch = x.namedChild(k);
                        if (ch?.type === "identifier" && ch.text) names.add(ch.text);
                        else walkImp(ch);
                    }
                    return;
                }
                if (t === "import_from_statement") {
                    const modNode = x.childForFieldName?.("module_name");
                    for (let k = 0; k < (x.namedChildCount || 0); k++) {
                        const ch = x.namedChild(k);
                        if (!ch || (modNode && ch.id === modNode.id) || ch.type === "relative_import") continue;
                        if (ch.type === "dotted_name" || ch.type === "identifier") names.add(ch.text.split(".")[0]);
                        else walkImp(ch);
                    }
                    return;
                }
                for (let k = 0; k < (x.namedChildCount || 0); k++) walkImp(x.namedChild(k));
            };
            walkImp(node);
        } else if (t === "expression_statement") {
            const assign = node.namedChild(0);
            if (assign?.type === "assignment") {
                const left = assign.childForFieldName?.("left");
                if (left?.type === "identifier" && left.text) names.add(left.text);
            }
        }
    }
    return names;
}

function hasTopLevelDeclOf(sourceText, symName, filePath = "") {
    // Prefer Tree-sitter AST so Python/Luau scopes, regexes, and `import { bar as other }` are exact (VA-008 / RA-077).
    const parsed = parseAstSync(filePath, sourceText);
    if (parsed?.root) {
        try {
            return collectAstTopLevelDeclNames(parsed.root).has(symName);
        } finally {
            parsed.root._tree?.delete?.();
        }
    }

    const masked = maskCodePreservingLayout(sourceText, filePath);
    const esc = escapeRegExp(symName);
    const isPy = /\.pyi?$/i.test(filePath);
    const isLuau = /\.luau?$/i.test(filePath);
    const declRe = new RegExp(
        `^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|const|let|var|type|interface|enum|def|fn|func|local\\s+function|local)\\s+${esc}(?![A-Za-z0-9_$])`,
    );
    const importDefaultRe = new RegExp(
        `^import\\s+(?:type\\s+)?(?:${esc}(?![A-Za-z0-9_$])|\\*\\s+as\\s+${esc}(?![A-Za-z0-9_$]))`,
    );
    const namedImportRe = /^import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}/;
    let depth = 0;
    for (const line of masked.split("\n")) {
        const trimmed = line.trim();
        const atTop = isPy || isLuau ? !/^[ \t]/.test(line) : depth === 0;
        if (atTop) {
            if (declRe.test(trimmed) || importDefaultRe.test(trimmed)) return true;
            const nm = namedImportRe.exec(trimmed);
            if (nm) {
                for (const part of nm[1].split(",")) {
                    const cleaned = part.replace(/^\s*type\s+/, "").trim();
                    const asM = /\bas\s+([A-Za-z_$][\w$]*)\s*$/.exec(cleaned);
                    const localName = asM ? asM[1] : cleaned;
                    if (localName === symName) return true;
                }
            }
        }
        if (!isPy && !isLuau) {
            for (let i = 0; i < line.length; i++) {
                if (line[i] === "{") depth++;
                else if (line[i] === "}" && depth > 0) depth--;
            }
        }
    }
    return false;
}

function findSameScopeCollision(graph, renameCtx, planned, newSym) {
    const defIds = new Set(renameCtx.defNodes.map((n) => n.id));
    const defOwnersByFile = new Map();
    for (const n of renameCtx.defNodes) {
        const rel = normalizeRel(n.path || n.file);
        if (!defOwnersByFile.has(rel)) defOwnersByFile.set(rel, new Set());
        defOwnersByFile.get(rel).add(n.owner || "");
    }
    const plannedFiles = new Set(planned.map((p) => p.rel));
    for (const n of graph.nodes) {
        if (defIds.has(n.id) || isFileLikeNode(n) || isArtifactNode(n) || n.name !== newSym) continue;
        const rel = normalizeRel(n.path || n.file);
        const owner = n.owner || "";
        if (defOwnersByFile.has(rel) && defOwnersByFile.get(rel).has(owner)) return rel;
        if (!renameCtx.isMemberRename && plannedFiles.has(rel) && !owner) return rel;
    }
    if (!renameCtx.isMemberRename) {
        for (const p of planned) {
            if (hasTopLevelDeclOf(p.beforeText, newSym, p.rel)) return p.rel;
        }
    }
    return null;
}

function keepLspVerifiedRanges(beforeText, allRanges, keptRanges, lspLines) {
    if (!lspLines?.size) return keptRanges;
    const keptStarts = new Set(keptRanges.map((r) => r.startIndex));
    const lineStarts = computeLineOffsets(beforeText);
    const merged = [...keptRanges];
    for (const r of allRanges) {
        if (keptStarts.has(r.startIndex)) continue;
        if (lspLines.has(offsetToLine(lineStarts, r.startIndex))) {
            keptStarts.add(r.startIndex);
            merged.push(r);
        }
    }
    return merged.sort((a, b) => a.startIndex - b.startIndex);
}

async function planSingleFileRename(absRoot, realRoot, rel, oldSym, newSym, renameCtx, opts) {
    if (!isCodeRenamePath(rel)) return { skipped: true };
    const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { noSymlinks: true });
    if (!safe) return { skipped: true };
    const originalBytes = readFileSync(safe.realFile);
    const decoded = decodeStrictUtf8(originalBytes, rel);
    if (decoded.error) return { aborted: { ok: false, error: decoded.error, file: rel } };
    const beforeText = decoded.text;
    if (!beforeText.includes(oldSym)) return { skipped: true };
    if (
        !renameCtx.defFiles.has(rel) &&
        !renameCtx.directSymbolFiles?.has(rel) &&
        !fileImportsOrAccessesSymbol(beforeText, oldSym, rel)
    ) {
        return { skipped: true };
    }
    let ranges = await findAstIdentifierRanges(safe.realFile, beforeText, oldSym);
    const astScoped = ranges !== null;
    if (ranges === null) {
        // Q9 / RA-014: fail closed on AST-unavailable renames unless explicit `unsafeRegex: true`.
        if (opts.unsafeRegex !== true) {
            return {
                aborted: {
                    ok: false,
                    astUnavailable: true,
                    file: rel,
                    error: `AST identifier analysis unavailable for ${rel}; refusing regex fallback. Pass unsafeRegex: true (--unsafe-regex) to proceed.`,
                },
            };
        }
        ranges = findWordBoundaryRanges(beforeText, oldSym, rel);
    }
    const rawRanges = ranges;
    ranges = filterPropertyRanges(beforeText, rawRanges, {
        isMemberRename: renameCtx.isMemberRename,
        isDefFile: renameCtx.defFiles.has(rel),
        oldSym,
        newSym,
        rel,
        renameCtx,
    });
    ranges = keepLspVerifiedRanges(beforeText, rawRanges, ranges, renameCtx.lspVerifiedLines?.get(rel));
    const unclear = lineAgainstIndex(beforeText, ranges, rel, oldSym, renameCtx);
    if (unclear !== undefined) {
        const error =
            `Nothing was changed: ${rel}:L${unclear} says "${oldSym}", which is the name of several things, ` +
            "and it is not certain that this one is meant there.";
        return { aborted: { ok: false, file: rel, error } };
    }
    if (ranges.length === 0) return { skipped: true };
    const afterText = applyRanges(beforeText, ranges, newSym);
    if (afterText === beforeText) return { skipped: true };
    const guard = await checkSyntaxDelta(safe.realFile, beforeText, afterText);
    if (!guard.ok) {
        return {
            aborted: {
                ok: false,
                error: `AST syntax guard aborted rename in ${rel} (introduced ${plural(guard.delta, "error")} near L${guard.firstErrorLine ?? "?"}). Zero files were written.`,
                file: rel,
                syntaxGuard: guard,
            },
        };
    }
    return {
        plan: {
            rel,
            abs: safe.realFile,
            originalBytes,
            originalMode: fileMode(safe.realFile),
            beforeText,
            afterText,
            afterBytes: Buffer.from(afterText, "utf8"),
            count: ranges.length,
            astScoped,
        },
    };
}

function rollbackRenameFiles(written, absRoot, lspPool) {
    const rollbackErrors = [];
    for (let i = written.length - 1; i >= 0; i--) {
        const w = written[i];
        try {
            const cur = tryLstatSync(w.abs) ? readFileSync(w.abs) : null;
            if (!cur || !cur.equals(w.afterBytes)) {
                rollbackErrors.push(`${w.rel}: modified concurrently; skipped rollback`);
                continue;
            }
            writeFileAtomic(w.abs, w.originalBytes, { mode: w.originalMode });
            notifyLsp(lspPool, absRoot, w.rel, w.beforeText);
        } catch (rbErr) {
            rollbackErrors.push(`${w.rel}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        }
    }
    return rollbackErrors;
}

async function commitPlannedRenames(planned, absRoot, ctxDir, opts) {
    for (const p of planned) {
        const casErr = checkCasUnchanged(p.abs, p.originalBytes, p.rel);
        if (casErr) return { ok: false, conflict: true, rolledBack: false, error: casErr };
    }
    const written = [];
    try {
        for (const p of planned) {
            const casErr = checkCasUnchanged(p.abs, p.originalBytes, p.rel);
            if (casErr) throw new Error(casErr);
            writeFileAtomic(p.abs, p.afterBytes, { mode: p.originalMode });
            written.push(p);
            notifyLsp(opts.lspPool, absRoot, p.rel, p.afterText);
        }
    } catch (err) {
        const rollbackErrors = rollbackRenameFiles(written, absRoot, opts.lspPool);
        const rolledBack = rollbackErrors.length === 0;
        const restored = Math.max(0, written.length - rollbackErrors.length);
        return {
            ok: false,
            rolledBack,
            ...(rollbackErrors.length ? { rollbackErrors } : {}),
            error: `Rename failed during write (${err.message}); rolled back ${restored}/${plural(written.length, "file")}${rollbackErrors.length ? `; rollback failures: ${rollbackErrors.join(", ")}` : ""}.`,
        };
    }
    if (!opts.noRefresh && existsSync(ctxDir)) {
        try {
            await ensureFreshGraph(absRoot, { contextDir: ctxDir });
        } catch (err) {
            return { ok: true, refreshWarning: err instanceof Error ? err.message : String(err) };
        }
    }
    return { ok: true };
}

async function augmentRenameCandidatesWithLsp(absRoot, graph, renameCtx, inScope, opts, warnings) {
    if (opts.lsp === false) return { lspUsed: false, lspAddedFiles: [] };
    if (!opts.lspPool && opts.lsp !== true) return { lspUsed: false, lspAddedFiles: [] };
    let tempPool = null;
    const lspPool = opts.lspPool ?? (tempPool = (await import("../lsp/pool.js")).createLspPool());
    const forceWarm = Boolean(opts.lsp);
    const timeoutMs = opts.lsp ? 5000 : 400;
    let lspUsed = false;
    const added = new Set();
    try {
        const cap = Math.min(4, renameCtx.defNodes.length);
        if (renameCtx.defNodes.length > cap) {
            warnings.push(`LSP reference augmentation capped at ${cap}/${renameCtx.defNodes.length} definition nodes.`);
        }
        for (let i = 0; i < cap; i++) {
            const lspRes = await fuseLspReferencesForSymbol({
                lspPool,
                repoRoot: absRoot,
                graph,
                symbol: renameCtx.defNodes[i],
                forceWarm,
                timeoutMs,
            });
            if (!lspRes?.used) continue;
            lspUsed = true;
            for (const loc of [...(lspRes.references ?? []), ...(lspRes.implementations ?? [])]) {
                const rel = normalizeRel(loc?.file);
                if (!rel || !inScope(rel) || !isCodeRenamePath(rel)) continue;
                if (!renameCtx.candidateFiles.has(rel)) added.add(rel);
                renameCtx.candidateFiles.add(rel);
                renameCtx.directSymbolFiles.add(rel);
                const lineNum = Number(loc?.line) || 0;
                if (lineNum > 0) {
                    if (!renameCtx.lspVerifiedLines) renameCtx.lspVerifiedLines = new Map();
                    if (!renameCtx.lspVerifiedLines.has(rel)) renameCtx.lspVerifiedLines.set(rel, new Set());
                    renameCtx.lspVerifiedLines.get(rel).add(lineNum);
                }
            }
        }
    } finally {
        if (tempPool) await tempPool.shutdownAll();
    }
    renameCtx.lspUsed = lspUsed;
    return { lspUsed, lspAddedFiles: [...added].sort() };
}

const countSites = (planned) => planned.reduce((sum, p) => sum + p.count, 0);

function formatRenameSummary(oldSym, newSym, planned) {
    const listed = planned.slice(0, 12).map((p) => `  ${p.rel} (${p.count})`);
    if (planned.length > 12)
        listed.push(`  … (+${plural(planned.length - 12, "more file")}; pass --json for full list)`);
    return `renamed ${oldSym} -> ${newSym} across ${plural(planned.length, "file")} (${plural(countSites(planned), "site")}):\n${listed.join("\n")}`;
}

export async function applyPlexerRename(rootDir, oldName, newName, opts = {}) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = contextDirFor(absRoot, opts.contextDir);
    const graph = opts.graph ?? loadGraphCached(ctxDir);
    const targetSpec = parseRenameTargetSpec(oldName, absRoot, graph);
    const { oldSym } = targetSpec;
    const newSym = String(newName || "").trim();
    if (!IDENT_VALID_RE.test(oldSym) || !IDENT_VALID_RE.test(newSym)) {
        return { ok: false, error: `Not a valid name: "${targetSpec.raw}" -> "${newSym}".` };
    }
    if (oldSym === newSym) return { ok: false, error: `Old and new symbol names are identical ("${oldSym}").` };
    if (!graph?.nodes?.length) return { ok: false, error: "No plexer graph found. Run `plexer build` first." };

    const scopes = opts.in ? [].concat(opts.in) : [];
    const prefixes = scopes.map((p) => normalizeRel(p).replace(/\/$/, "")).filter(Boolean);
    const inScope = (rel) => !prefixes.length || prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
    const renameCtx = collectRenameCandidates(graph, targetSpec, inScope);
    if (renameCtx.errorRes) return renameCtx.errorRes;

    const warnings = [];
    const outOfScope = [...renameCtx.outOfScopeCallers].sort();
    if (prefixes.length > 0 && outOfScope.length > 0) {
        const list = outOfScope.slice(0, 5).join(", ");
        warnings.push(
            `Skipped ${plural(outOfScope.length, "caller file")} outside --in scope: ${list}${outOfScope.length > 5 ? ", ..." : ""}.`,
        );
    }

    const { lspUsed, lspAddedFiles } = await augmentRenameCandidatesWithLsp(
        absRoot,
        graph,
        renameCtx,
        inScope,
        opts,
        warnings,
    );

    const planned = [];
    for (const rel of [...renameCtx.candidateFiles].sort()) {
        const res = await planSingleFileRename(absRoot, realRoot, rel, oldSym, newSym, renameCtx, opts);
        if (res.aborted) return res.aborted;
        if (res.plan) planned.push(res.plan);
    }
    if (renameCtx.isMemberRename) warnings.push(...interfaceWarnings(graph, renameCtx.defNodes[0]));
    if (renameCtx.leftAlone.length) {
        const places = renameCtx.leftAlone.slice(0, 8).join(", ") + (renameCtx.leftAlone.length > 8 ? ", …" : "");
        warnings.push(`Left as they are, because the index does not link them to this definition: ${places}.`);
    }
    if (planned.length === 0)
        return { ok: false, error: `Found definition for "${oldSym}" but 0 replaceable AST identifier occurrences.` };

    await warmGrammars(planned.map((p) => p.abs));
    const collisionFile = findSameScopeCollision(graph, renameCtx, planned, newSym);
    if (collisionFile) {
        return {
            ok: false,
            collision: true,
            file: collisionFile,
            error: `Rename collision: symbol "${newSym}" already exists in ${collisionFile} (same scope). Zero files were written.`,
        };
    }

    const files = planned.map((p) => ({ file: p.rel, sites: p.count, astScoped: p.astScoped }));
    let refreshWarning = null;
    let testResult = null;
    if (!opts.dryRun) {
        const writeRes = await commitPlannedRenames(planned, absRoot, ctxDir, opts);
        if (!writeRes.ok) return writeRes;
        refreshWarning = writeRes.refreshWarning;

        const testOutcome = await runTestsAndMaybeRollback({
            absRoot,
            ctxDir,
            targets: planned.map((p) => p.rel),
            opts,
            label: "rename",
            rollbackFn: () => rollbackRenameFiles(planned, absRoot, opts.lspPool),
        });
        testResult = testOutcome.testResult;
        if (testOutcome.testsFailed) {
            const finalRefreshWarn = testOutcome.refreshWarning ?? refreshWarning;
            return {
                ok: false,
                rolledBack: testOutcome.rolledBack,
                ...(testOutcome.rollbackErrors.length ? { rollbackErrors: testOutcome.rollbackErrors } : {}),
                testsFailed: true,
                testResult,
                filesChanged: planned.length,
                files,
                ...(warnings.length ? { warnings } : {}),
                ...(finalRefreshWarn ? { refreshWarning: finalRefreshWarn } : {}),
                error: testOutcome.error,
            };
        }
    }
    return {
        ok: true,
        dryRun: Boolean(opts.dryRun),
        oldName: oldSym,
        newName: newSym,
        filesChanged: planned.length,
        totalSites: countSites(planned),
        files,
        summary: `${opts.dryRun ? "[dry-run] " : ""}${formatRenameSummary(oldSym, newSym, planned)}`,
        ...(warnings.length ? { warnings } : {}),
        ...(lspUsed ? { lspUsed: true } : {}),
        ...(lspAddedFiles.length > 0 ? { lspAddedFiles } : {}),
        ...(refreshWarning ? { refreshWarning } : {}),
        ...(testResult ? { testResult } : {}),
    };
}
