/** What other files can see of a file, to tell whether an edit can matter to them. */
import { pushMap } from "../util/paths.js";
import { checksIn, hasDemands } from "./guards.js";
import { suffixOf } from "./project.js";

export const typesOf = (rawEdges) => rawEdges.find(({ types }) => types)?.types;
/** The first and last line of a definition. */
export const rangeOf = (span) => span.match(/\d+/g).map(Number);

/** The text from this line up to the end of the parameters (and any multi-line Rust `where`/return signature before `{`/`;`). */
export function headerAt(lines, start) {
    const text = lines.slice(start - 1, start + 40).join("\n"),
        open = text.indexOf("(");
    let depth = 0;
    for (let i = open; i >= 0 && i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth === 0) {
            const nl = text.indexOf("\n", i);
            const firstLineEnd = nl < 0 ? text.length : nl + 1;
            const sameLineTail = text.slice(i + 1, firstLineEnd);
            // If the body or terminator already starts on this line, stop here.
            if (/[{;:]|=>/.test(sameLineTail) || nl < 0) return text.slice(0, firstLineEnd);
            // Include multi-line `where` clauses or return types before `{` or `;` (e.g. Rust).
            const rest = text.slice(firstLineEnd);
            if (/^\s*(?:where\b|->)/.test(rest)) {
                const bodyAt = rest.search(/[{;]/);
                if (bodyAt >= 0) return text.slice(0, firstLineEnd + bodyAt + 1);
            }
            return text.slice(0, firstLineEnd);
        }
    }
    return text;
}

/** One text for each name, to compare. */
const asTexts = (shapes) =>
    new Map([...shapes].map(([suffix, all]) => [suffix, JSON.stringify(all.map((one) => JSON.stringify(one)).sort())]));

/**
 * Remembers what `read` makes of a file, as one text for each name. After an edit, the text before the next one is
 * known.
 */
function remembered(read) {
    const known = new WeakMap();
    return (file, source) => {
        if (!known.has(file)) known.set(file, asTexts(read(file, source)));
        return known.get(file);
    };
}

/** True when a Python class declaration is a `@dataclass` or `NamedTuple` whose field order is positional API. */
function isOrderedPythonRecord(lines, start, signature) {
    if (/\b(?:NamedTuple|TypedDict)\b/.test(signature ?? "")) return true;
    for (let ln = start - 2; ln >= Math.max(0, start - 8); ln--) {
        const t = lines[ln].trim();
        if (!t || t.startsWith("#")) continue;
        if (!t.startsWith("@")) break;
        if (/^@(?:dataclasses\.)?dataclass\b/.test(t)) return true;
    }
    return false;
}

/** Collects ordered field names per Python class from `nodes` so field reorderings show up in outlines. */
function pythonFieldsByClass(nodes) {
    const map = new Map();
    for (const { id, kind, span } of nodes) {
        if (kind !== "field" || !id.includes("#")) continue;
        const suffix = suffixOf(id),
            dot = suffix.lastIndexOf(".");
        if (dot >= 0) pushMap(map, suffix.slice(0, dot), [rangeOf(span)[0], suffix.slice(dot + 1)]);
    }
    return map;
}

/** Collects non-doc Rust `#[...]` attributes or Python `@...` decorators immediately preceding 1-indexed `start`. */
function leadingContractAttrs(lines, start, filePath) {
    const isRs = filePath.endsWith(".rs");
    const isPy = /\.pyi?$/.test(filePath);
    if (!isRs && !isPy) return "";
    if (isPy && /^\s*@/.test(lines[start - 1] ?? "")) return "";
    const out = [];
    for (let i = start - 2; i >= Math.max(0, start - 24); i--) {
        const t = (lines[i] ?? "").trim();
        if (!t || (isRs && t.startsWith("//")) || (isPy && t.startsWith("#"))) continue;
        if (isRs && (t.startsWith("#[") || (out.length && (t.endsWith("]") || t.endsWith(","))))) {
            if (!t.startsWith("#[doc")) out.unshift(t);
            continue;
        }
        if (isPy && t.startsWith("@")) {
            out.unshift(t);
            continue;
        }
        break;
    }
    return out.length ? `${out.join("\n")}\n` : "";
}

/** Collects immediately preceding TypeScript overload signature lines for a function/method named `fnName`. */
function leadingTsOverloads(lines, start, fnName) {
    if (!fnName) return "";
    const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sigRe = new RegExp(`(?:^|\\s)(?:function\\s+)?${escaped}\\s*(?:<[^>]*>)?\\s*\\(`);
    const out = [];
    for (let i = start - 2; i >= Math.max(0, start - 40); i--) {
        const t = (lines[i] ?? "").trim();
        if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
        if (t.endsWith(";") && sigRe.test(t)) {
            out.unshift(t);
            continue;
        }
        break;
    }
    return out.length ? `${out.join("\n")}\n` : "";
}

/** Formats declaration text for one symbol node in `readDeclarations`. */
function declarationText(node, lines, isChecking, pyFieldsByClass, filePath = "") {
    const { id, kind, signature, span } = node;
    const [start, end] = rangeOf(span),
        code = lines.slice(start - 1, end).join("\n"),
        attrs = /^(?:struct|enum|trait|class|function|method)$/.test(kind)
            ? leadingContractAttrs(lines, start, filePath)
            : "";
    if (/^(?:class|module|namespace)$/.test(kind)) {
        if (pyFieldsByClass && kind === "class" && isOrderedPythonRecord(lines, start, signature)) {
            const ordered = (pyFieldsByClass.get(suffixOf(id)) ?? [])
                .sort((a, b) => a[0] - b[0])
                .map(([, name]) => name);
            if (ordered.length) return `${attrs}${signature} [${ordered.join(",")}]`;
        }
        return `${attrs}${signature}`; // Its code is that of its members.
    }
    if (kind === "function" || kind === "method") {
        const overloads = /\.[cm]?tsx?$/.test(filePath)
            ? leadingTsOverloads(lines, start, suffixOf(id).split(".").at(-1))
            : "";
        return attrs + overloads + headerAt(lines, start) + (isChecking ? checksIn(code) : "");
    }
    return attrs + code;
}

/**
 * The definitions of a file as others see them, by name: `[kind, exported, text]`. Of the code in a function, only its
 * checks count.
 */
function readDeclarations({ nodes }, source) {
    const shapes = new Map(),
        lines = source.split("\n"),
        filePath = nodes[0]?.path ?? "",
        isChecking = nodes.length > 0 && hasDemands(filePath),
        pyFields = /\.pyi?$/.test(filePath) ? pythonFieldsByClass(nodes) : null;
    for (const node of nodes) {
        if (!node.id.includes("#")) continue;
        pushMap(shapes, suffixOf(node.id), [
            node.kind,
            node.exported,
            declarationText(node, lines, isChecking, pyFields, filePath),
        ]);
    }
    return shapes;
}

/**
 * The same with what types say about the definitions, such as the result of a function, and with the exports and
 * imports.
 */
function readOutline(file, source) {
    const { rawEdges } = file,
        shapes = readDeclarations(file, source),
        record = typesOf(rawEdges) ?? { terms: [], defs: {} };
    const expand = (value, depth = 0) => {
        const [op, ...rest] = record.terms[value] ?? [];
        return depth > 6 ? op : [op, ...rest.map((part) => inTerm(op, part, depth))];
    };
    const inTerm = (op, part, depth) => {
        if (Array.isArray(part)) return part.map((one) => inTerm(op, one, depth));
        if (part && typeof part === "object")
            return Object.entries(part).map(([key, one]) => [key, inTerm(op, one, depth)]);
        return typeof part === "number" && record.terms[part] ? expand(part, depth + 1) : part;
    };
    for (const [suffix, facts] of Object.entries(record.defs)) pushMap(shapes, suffix, inTerm("", facts, 0));
    const passedOn = rawEdges.filter(({ relation }) => relation === "reexports").map(({ line, ...edge }) => edge);
    pushMap(shapes, "", [record.imports, record.stars?.map((star) => expand(star)), passedOn]);
    if (/\.pyi?$/.test(file.nodes[0]?.path ?? "") && /^\s*__all__\s*=/m.test(source)) {
        const m = /^\s*__all__\s*=\s*[\[(][\s\S]*?[\])]/m.exec(source);
        if (m) pushMap(shapes, "__all__", m[0].replace(/\s+/g, " ").trim());
    }
    return shapes;
}

const declarations = remembered(readDeclarations),
    outline = remembered(readOutline);
const differing = (before, after) =>
    new Set([...before.keys(), ...after.keys()].filter((suffix) => before.get(suffix) !== after.get(suffix)));

/** The names of what can be different for others after an edit. "" stands for the imports and exports. */
export const changedNames = (old, now) => differing(outline(...old), outline(...now));

/** The names of the definitions that are written differently for others after an edit. */
export const changedDeclarations = (old, now) => differing(declarations(...old), declarations(...now));

export const hasErrors = ({ rawEdges }) => Boolean(typesOf(rawEdges)?.hasErrors);

/**
 * Finds type aliases in loaded barrel/facade files (up to 2 hops) that directly alias a changed type in `targetPath`
 * (e.g. `export type PublicCfg = InternalCfg`), returning `[{ aliasNode, sourceType }]`.
 */
export function barrelAliasedTypes(before, targetPath, changedTypeList) {
    if (!changedTypeList?.length) return [];
    const byTargetId = new Map(changedTypeList.map((entry) => [entry.node.id, entry]));
    const { evaluator, repository } = before.linker;
    const out = [];
    const seenIds = new Set(byTargetId.keys());
    const resolveToSource = (node) => {
        let cur = { node };
        for (let hop = 0; hop < 2; hop++) {
            const next = evaluator.aliased(cur);
            if (!next?.node || next.isOutside) break;
            const match = byTargetId.get(next.node.id);
            if (match) return match;
            cur = next;
        }
        return null;
    };
    for (const [fPath, file] of before.files) {
        if (fPath === targetPath) continue;
        for (const node of file.nodes) {
            if (node.kind !== "type" || seenIds.has(node.id)) continue;
            const repoNode = repository.node(node.id);
            if (!repoNode) continue;
            const src = resolveToSource(repoNode);
            if (!src) continue;
            seenIds.add(node.id);
            out.push({ ...src, node: repoNode, aliasedFrom: src.node });
        }
    }
    return out;
}
