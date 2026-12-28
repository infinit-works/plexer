/**
 * The parsed syntax tree as plain objects. Each access to a tree-sitter node crosses into WASM memory and returns a new
 * object, so extraction copies the tree once and then reads properties. A node has the tree-sitter names that
 * extraction uses, and is always the same object. Comments are among its `children`, but not among the named ones: they
 * can stand anywhere, and would move the parts of a list.
 */
import { parseTree } from "./last-trees.js";

const NONE = Object.freeze([]);
const PARSERS = new WeakMap();
/** Per-Language table of `(isNamed && !type.endsWith("comment"))` indexed by `nodeTypeId`: 0=unknown, 1=false, 2=true. */
const LANG_NAMED = new WeakMap();

class SyntaxNode {
    constructor(tree, parent, type, fieldName, isNamed, startIndex, endIndex) {
        this.tree = tree;
        this.id = tree.size++;
        this.parent = parent;
        this.type = type;
        this.fieldName = fieldName;
        this.isNamed = isNamed;
        this.startIndex = startIndex;
        this.endIndex = endIndex;
        this.children = NONE;
        this.named = null;
        this.hasError = false;
        this.matches = undefined;
    }

    get text() {
        return this.tree.source.slice(this.startIndex, this.endIndex);
    }
    get startPosition() {
        return this.tree.positionAt(this.startIndex);
    }
    get endPosition() {
        return this.tree.positionAt(this.endIndex);
    }
    get childCount() {
        return this.children.length;
    }
    get namedChildren() {
        if (this.named !== null) return this.named;
        const children = this.children;
        const len = children.length;
        if (len === 0) return (this.named = NONE);
        let out = null;
        for (let i = 0; i < len; i++) {
            const c = children[i];
            if (c.isNamed) {
                if (out === null) out = [c];
                else out.push(c);
            }
        }
        return (this.named = out ?? NONE);
    }
    get namedChildCount() {
        return this.namedChildren.length;
    }
    get nextSibling() {
        return this.sibling("children", 1);
    }
    get previousSibling() {
        return this.sibling("children", -1);
    }
    get nextNamedSibling() {
        return this.sibling("namedChildren", 1);
    }
    get previousNamedSibling() {
        return this.sibling("namedChildren", -1);
    }

    child(i) {
        return this.children[i] ?? null;
    }
    namedChild(i) {
        return this.namedChildren[i] ?? null;
    }
    fieldNameForChild(i) {
        return this.children[i]?.fieldName ?? null;
    }

    childForFieldName(name) {
        const children = this.children;
        for (let i = 0, len = children.length; i < len; i++) {
            const c = children[i];
            if (c.fieldName === name) return c;
        }
        return null;
    }

    childrenForFieldName(name) {
        const children = this.children;
        const out = [];
        for (let i = 0, len = children.length; i < len; i++) {
            const c = children[i];
            if (c.fieldName === name) out.push(c);
        }
        return out;
    }

    sibling(list, step) {
        const all = this.parent?.[list];
        const at = all ? all.indexOf(this) : -1;
        return at < 0 ? null : (all[at + step] ?? null);
    }
}

class SyntaxTree {
    constructor(source) {
        this.source = source;
        this.size = 0;
        this.lineStarts = null;
    }

    positionAt(index) {
        if (!this.lineStarts) {
            this.lineStarts = [0];
            for (let at = this.source.indexOf("\n"); at >= 0; at = this.source.indexOf("\n", at + 1))
                this.lineStarts.push(at + 1);
        }
        let low = 0,
            high = this.lineStarts.length - 1;
        while (low < high) {
            const mid = (low + high + 1) >> 1;
            if (this.lineStarts[mid] <= index) low = mid;
            else high = mid - 1;
        }
        return { row: low, column: index - this.lineStarts[low] };
    }
}

function namedTableFor(language) {
    let table = LANG_NAMED.get(language);
    if (!table) {
        table = new Uint8Array((language.types?.length ?? 0) + 1);
        LANG_NAMED.set(language, table);
    }
    return table;
}

/** Copies a tree-sitter tree. `byId` collects only nodes whose `startIndex` is in `wantedStarts`, to match query captures. */
function copyTree(wasmTree, source, language, byId, wantedStarts) {
    const tree = new SyntaxTree(source),
        cursor = wasmTree.walk(),
        types = language.types,
        fields = language.fields,
        namedTable = namedTableFor(language),
        namedLen = namedTable.length;
    const visit = (parent) => {
        const typeId = cursor.nodeTypeId;
        const type = types[typeId] || "ERROR";
        let isNamed;
        if (typeId < namedLen) {
            let cached = namedTable[typeId];
            if (cached === 0) {
                cached = cursor.nodeIsNamed && !type.endsWith("comment") ? 2 : 1;
                namedTable[typeId] = cached;
            }
            isNamed = cached === 2;
        } else {
            isNamed = cursor.nodeIsNamed && !type.endsWith("comment");
        }
        const fieldId = cursor.currentFieldId;
        const fieldName = fieldId ? (fields[fieldId] ?? null) : null;
        const startIndex = cursor.startIndex;
        const endIndex = cursor.endIndex;
        const node = new SyntaxNode(tree, parent, type, fieldName, isNamed, startIndex, endIndex);
        if (byId && (!wantedStarts || wantedStarts.has(startIndex))) byId.set(cursor.nodeId, node);
        return node;
    };
    const root = visit(null);
    root.hasError = wasmTree.rootNode.hasError;
    let node = root;
    for (;;) {
        if (cursor.gotoFirstChild()) {
            const first = visit(node);
            node.children = [first];
            node = first;
            continue;
        }
        while (node.parent && !cursor.gotoNextSibling()) {
            cursor.gotoParent();
            node = node.parent;
        }
        if (!node.parent) break;
        const next = visit(node.parent);
        node.parent.children.push(next);
        node = next;
    }
    cursor.delete();
    return root;
}

export function parserFor(treeSitter, language) {
    let parser = PARSERS.get(language);
    if (!parser) {
        parser = new treeSitter.Parser();
        parser.setLanguage(language);
        PARSERS.set(language, parser);
    }
    return parser;
}

/** The lines that could not be parsed, and the tokens that the grammar had to make up. */
function brokenLines(node) {
    if (!node.hasError) return 0;
    if (node.isError) return node.endPosition.row - node.startPosition.row + 1;
    return node.isMissing ? 1 : node.children.reduce((sum, child) => sum + brokenLines(child), 0);
}

/** The tree of `source`, or of a rewritten one when that has fewer lines that can't be parsed. */
export function parseBest(parser, source, rewrite) {
    const text = rewrite(source, false),
        first = parseTree(parser, text),
        fixed = first.tree?.rootNode.hasError ? rewrite(source, true) : text;
    const second = fixed === text ? null : parseTree(parser, fixed);
    if (!second?.tree) return first;
    const [kept, dropped] =
        brokenLines(second.tree.rootNode) < brokenLines(first.tree.rootNode) ? [second, first] : [first, second];
    dropped.tree.delete();
    return kept;
}

/**
 * Parses `source` and returns the root node. `rewrite(source, isBroken)` can replace code that the grammar does not
 * know by code of the same length. With a query, `root.matches` lists the captures of each match. Returns null when
 * parsing took too long, and then sets `timeoutMs` on `failure`.
 */
export function parseSyntax(
    treeSitter,
    language,
    source,
    { query = null, failure = {}, rewrite = (code) => code } = {},
) {
    const { tree, timedOut, timeoutMs } = parseBest(parserFor(treeSitter, language), source, rewrite);
    if (timedOut) failure.timeoutMs = timeoutMs;
    if (!tree) return null;
    try {
        let byId = null,
            wantedStarts = null,
            rawMatches = null;
        if (query) {
            rawMatches = query.matches(tree.rootNode);
            if (rawMatches.length > 0) {
                byId = new Map();
                wantedStarts = new Set();
                for (let i = 0; i < rawMatches.length; i++) {
                    const captures = rawMatches[i].captures;
                    for (let j = 0; j < captures.length; j++) wantedStarts.add(captures[j].node.startIndex);
                }
            }
        }
        const root = copyTree(tree, source, language, byId, wantedStarts);
        if (query) {
            root.matches = rawMatches.map((m) => m.captures.map((c) => ({ name: c.name, node: byId.get(c.node.id) })));
        }
        return root;
    } finally {
        tree.delete();
    }
}
