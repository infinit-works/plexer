/**
 * Turns a SCIP index (compiler-resolved definitions and references) into the frozen answer format.
 *
 * Rules, fixed before any tool was scored:
 *   - A definition is a named function, method, type, macro or module-level value inside the project. Locals,
 *     parameters, plain fields and enum members are left out, because not every tool claims to record them.
 *     A field that holds a function counts as a function.
 *   - Overloads, property setters and other repeated definitions of one symbol are one definition with several lines.
 *   - `new X()` counts as a use of X, not of its constructor.
 *   - A use of an interface or base method is "via" each implementation: a tool that links it to an implementation
 *     is neither right nor wrong. So is a link between the base declaration itself and an implementation, and a use of
 *     an object member that only holds the definition (`api = { sign }`).
 *   - Any other occurrence of a definition's name is kept as "elsewhere", so a wrong link can be told apart from one
 *     the compiler could not check.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFINITION = 1;
export const USE = { other: 0, call: 1, import: 2 };
const NAME = /^#?[\p{L}_$][\p{L}\p{N}_$]*!?$/u;
const CONSTRUCTOR = /`<constructor>`\(\+?\d*\)\.$/;

async function readIndex(file, toolsDir) {
    const from = (path) => import(pathToFileURL(join(toolsDir, "node_modules", path)));
    const { IndexSchema } = await from("@scip-code/scip/dist/scip_pb.js");
    const { fromBinary } = await import(
        pathToFileURL(createRequire(join(toolsDir, "package.json")).resolve("@bufbuild/protobuf"))
    );
    return fromBinary(IndexSchema, readFileSync(file));
}

/** [line, startCharacter, endCharacter], zero-based. A name never spans lines. */
function nameRange(occurrence) {
    const typed = occurrence.typedRange;
    if (typed?.case === "singleLineRange")
        return [typed.value.line, typed.value.startCharacter, typed.value.endCharacter];
    if (typed?.case === "multiLineRange") return null;
    return occurrence.range.length === 3 ? occurrence.range : null;
}

function enclosingLines(occurrence) {
    const typed = occurrence.typedEnclosingRange;
    if (typed?.case === "singleLineEnclosingRange") return [typed.value.line, typed.value.line];
    if (typed?.case === "multiLineEnclosingRange") return [typed.value.startLine, typed.value.endLine];
    const range = occurrence.enclosingRange;
    if (!range.length) return null;
    return range.length === 4 ? [range[0], range[2]] : [range[0], range[0]];
}

/** Text of a line between two columns, and what follows it, in the document's own column unit. */
function slicer(encoding) {
    if (encoding === 1)
        return (line, a, b) => {
            const bytes = Buffer.from(line);
            return [bytes.subarray(a, b).toString(), bytes.subarray(b).toString()];
        };
    if (encoding === 3)
        return (line, a, b) => {
            const chars = [...line];
            return [chars.slice(a, b).join(""), chars.slice(b).join("")];
        };
    return (line, a, b) => [line.slice(a, b), line.slice(b)];
}

/** "function", "type", "value", or null when the symbol is not a kind this benchmark scores. */
function definitionKind(symbol, isFunctionName) {
    if (/\)\.$/.test(symbol) || symbol.endsWith("!")) return "function";
    const parent = symbol.replace(/(?:`(?:[^`]|``)*`|[\w$+-]+)[#.]$/, "");
    if (symbol.endsWith("#")) return parent.endsWith("#") ? null : "type";
    if (!symbol.endsWith(".")) return null;
    return isFunctionName ? "function" : parent.endsWith("/") ? "value" : null;
}

const CALL = /^\s*(?:<[^()]*>|::<[^()]*>)?\s*!?\s*\(/;

export async function answersFromScip({ index, toolsDir, root, scopes }) {
    const { documents } = await readIndex(index, toolsDir);
    const documentsInRoot = documents
        .filter((d) => scopes[d.relativePath])
        .sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
    const files = documentsInRoot.map((d) => d.relativePath);
    const definitions = new Map(),
        uses = [],
        bases = new Map(),
        held = [];
    documentsInRoot.forEach((document, file) => {
        const lines = readFileSync(join(root, document.relativePath), "utf8").split(/\r?\n/);
        const slice = slicer(document.positionEncoding);
        const { functions, imports, members = [] } = scopes[document.relativePath];
        const localDefinitions = new Set(
            document.occurrences
                .filter((o) => o.symbolRoles & DEFINITION && o.symbol.startsWith("local "))
                .map((o) => o.symbol),
        );
        const symbolsAt = new Map();
        const functionNames = new Set(functions.map((f) => f[2]));
        const inImport = (line) => imports.some(([a, b]) => line >= a && line <= b);
        for (const info of document.symbols) {
            const targets = info.relationships.filter((r) => r.isImplementation).map((r) => r.symbol);
            if (targets.length) bases.set(info.symbol, [...(bases.get(info.symbol) ?? []), ...targets]);
        }
        for (const occurrence of document.occurrences) {
            const range = nameRange(occurrence);
            if (!range || !occurrence.symbol) continue;
            const line = range[0] + 1;
            const [name, after] = slice(lines[range[0]] ?? "", range[1], range[2]);
            if (!NAME.test(name)) continue;
            const local = occurrence.symbol.startsWith("local ");
            // An import the compiler could not follow is a local without a definition.
            if (local && !localDefinitions.has(occurrence.symbol)) continue;
            const symbol = local ? null : occurrence.symbol.replace(CONSTRUCTOR, "");
            const position = `${range[0]}:${range[1]}`;
            if (symbol) symbolsAt.set(position, [...(symbolsAt.get(position) ?? []), symbol]);
            if (occurrence.symbolRoles & DEFINITION) {
                const kind =
                    !local && !CONSTRUCTOR.test(occurrence.symbol) && definitionKind(symbol, functionNames.has(line));
                if (!kind) continue;
                const known = definitions.get(symbol);
                if (!known) definitions.set(symbol, { file, name, kind, lines: [line] });
                else if (known.file === file && !known.lines.includes(line)) known.lines.push(line);
                continue;
            }
            // scip-python marks only the first `def` of an overload or property as its definition.
            const redefined = functionNames.has(line) && definitions.get(symbol);
            if (
                redefined &&
                redefined.file === file &&
                new RegExp(`^\\s*(?:async\\s+)?def\\s+${redefined.name}\\b`).test(lines[range[0]])
            ) {
                if (!redefined.lines.includes(line)) redefined.lines.push(line);
                continue;
            }
            uses.push({
                symbol,
                name,
                file,
                line,
                use: inImport(line) ? USE.import : CALL.test(after) ? USE.call : USE.other,
            });
        }
        for (const [key, value] of members) {
            for (const symbol of symbolsAt.get(value) ?? [])
                for (const holder of symbolsAt.get(key) ?? []) held.push([symbol, holder]);
        }
    });
    for (const [symbol, holder] of held)
        if (definitions.has(symbol) && !definitions.has(holder))
            bases.set(symbol, [...(bases.get(symbol) ?? []), holder]);
    matchTypeLiterals(definitions, uses);
    rustTraitMethods(definitions, uses, bases);
    return freeze({ files, definitions, uses, bases, scopes });
}

/** scip-typescript numbers the type literals of a file anew in every file that uses them. */
function matchTypeLiterals(definitions, uses) {
    const plain = (symbol) => symbol.replace(/typeLiteral\d+/g, "typeLiteral"),
        byPlain = new Map();
    for (const symbol of definitions.keys())
        if (symbol.includes("typeLiteral")) byPlain.set(plain(symbol), [...(byPlain.get(plain(symbol)) ?? []), symbol]);
    for (const use of uses) {
        if (!use.symbol?.includes("typeLiteral") || definitions.has(use.symbol)) continue;
        const matches = byPlain.get(plain(use.symbol));
        if (matches?.length === 1) use.symbol = matches[0];
    }
}

/** rust-analyzer does not relate `impl Trait for Type` methods to the trait, so they are matched by trait and method name. */
function rustTraitMethods(definitions, uses, bases) {
    const traitMethods = new Map();
    for (const { symbol } of uses) {
        const method = symbol?.match(/(\w+#\w+\(\)\.)$/)?.[1];
        if (method) traitMethods.set(method, (traitMethods.get(method) ?? new Set()).add(symbol));
    }
    for (const symbol of definitions.keys()) {
        const [, trait, method] = symbol.match(/impl#\[(?:`[^`]*`|\w+)\]\[`?(\w+)[^\]]*\](\w+\(\)\.)$/) ?? [];
        const targets = trait && traitMethods.get(`${trait}#${method}`);
        if (targets) bases.set(symbol, [...targets]);
    }
}

/** Every base symbol of a symbol, following overrides of overrides. */
function ancestors(symbol, bases) {
    const seen = new Set(),
        queue = [...(bases.get(symbol) ?? [])];
    while (queue.length) {
        const next = queue.pop();
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(...(bases.get(next) ?? []));
    }
    return seen;
}

export function freeze({ files, definitions, uses, bases, scopes }) {
    const ordered = [...definitions].sort(
        ([, a], [, b]) => a.file - b.file || a.lines[0] - b.lines[0] || (a.name < b.name ? -1 : 1),
    );
    const position = new Map(ordered.map(([symbol], i) => [symbol, i]));
    const names = [...new Set(ordered.map(([, d]) => d.name))].sort();
    const nameIndex = new Map(names.map((name, i) => [name, i]));
    const implementations = new Map();
    for (const [symbol, i] of position)
        for (const base of ancestors(symbol, bases))
            implementations.set(base, [...(implementations.get(base) ?? []), i]);
    const refs = [],
        via = [],
        elsewhere = [];
    for (const [base, targets] of implementations) {
        const { file, lines } = definitions.get(base) ?? { lines: [] };
        for (const line of lines) for (const i of targets) via.push([i, file, line]);
        if (position.has(base))
            for (const i of targets)
                for (const line of ordered[i][1].lines) via.push([position.get(base), ordered[i][1].file, line]);
    }
    for (const { symbol, name, file, line, use } of uses) {
        if (position.has(symbol)) refs.push([position.get(symbol), file, line, use]);
        else if (nameIndex.has(name)) elsewhere.push([nameIndex.get(name), file, line]);
        for (const i of implementations.get(symbol) ?? []) via.push([i, file, line]);
    }
    return {
        files,
        names,
        definitions: ordered.map(([, d]) => [d.file, nameIndex.get(d.name), d.kind, ...d.lines]),
        refs: pack(refs),
        via: pack(via),
        elsewhere: pack(elsewhere),
        functions: files.map((file) => scopes[file].functions.sort((a, b) => a[0] - b[0] || b[1] - a[1]).flat()),
    };
}

/** Sorted unique rows as one flat array, each column stored as the difference from the row above. */
export function pack(rows) {
    rows.sort((a, b) => a.reduce((order, value, i) => order || value - b[i], 0));
    const out = [];
    let previous = null;
    for (const row of rows) {
        if (previous && row.every((value, i) => value === previous[i])) continue;
        row.forEach((value, i) => out.push(value - (previous?.[i] ?? 0)));
        previous = row;
    }
    return out;
}

export function unpack(flat, width) {
    const rows = [];
    for (let i = 0; i < flat.length; i += width)
        rows.push(flat.slice(i, i + width).map((delta, column) => delta + (rows.at(-1)?.[column] ?? 0)));
    return rows;
}

/** Function ranges a Rust index already carries, plus `use` items. */
export async function rustScopes({ index, toolsDir, root }) {
    const { documents } = await readIndex(index, toolsDir);
    const out = {};
    for (const document of documents) {
        const text = readFileSync(join(root, document.relativePath), "utf8");
        const lineAt = (offset) => text.slice(0, offset).split("\n").length;
        out[document.relativePath] = {
            functions: document.occurrences
                .filter((o) => o.symbolRoles & DEFINITION && /\)\.$/.test(o.symbol) && enclosingLines(o))
                .map((o) => [...enclosingLines(o).map((line) => line + 1), nameRange(o)[0] + 1]),
            imports: [...text.matchAll(/^[ \t]*(?:pub(?:\([^)]*\))?\s+)?use\s[^;]*;/gm)].map((m) => [
                lineAt(m.index),
                lineAt(m.index + m[0].length),
            ]),
        };
    }
    return out;
}
