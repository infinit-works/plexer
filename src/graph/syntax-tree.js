/**
 * The parsed syntax tree as plain objects. Each access to a tree-sitter node crosses into WASM memory and returns a new
 * object, so extraction copies the tree once and then reads properties. A node has the tree-sitter names that
 * extraction uses, and is always the same object. Comments are among its `children`, but not among the named ones: they
 * can stand anywhere, and would move the parts of a list.
 */
import { parseTree } from "./last-trees.js";

const NONE = Object.freeze([]);
const PARSERS = new WeakMap();

class SyntaxNode {
    constructor(tree, parent, cursor) {
        this.tree = tree;
        this.id = tree.size++;
        this.parent = parent;
        this.type = cursor.nodeType;
        this.fieldName = cursor.currentFieldName;
        this.isNamed = cursor.nodeIsNamed && !this.type.endsWith("comment");
        this.startIndex = cursor.startIndex;
        this.endIndex = cursor.endIndex;
        this.children = NONE;
        this.named = null;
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
        return (this.named ??= this.children.length ? this.children.filter((c) => c.isNamed) : NONE);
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
        for (const c of this.children) if (c.fieldName === name) return c;
        return null;
    }

    childrenForFieldName(name) {
        return this.children.filter((c) => c.fieldName === name);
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

/** Copies a tree-sitter tree. `byId` collects the copy of each node, to find the nodes a query returns. */
function copyTree(wasmTree, source, byId) {
    const tree = new SyntaxTree(source),
        cursor = wasmTree.walk();
    const visit = (parent) => {
        const node = new SyntaxNode(tree, parent, cursor);
        byId?.set(cursor.nodeId, node);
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
        const byId = query && new Map(),
            root = copyTree(tree, source, byId);
        if (query)
            root.matches = query
                .matches(tree.rootNode)
                .map((m) => m.captures.map((c) => ({ name: c.name, node: byId.get(c.node.id) })));
        return root;
    } finally {
        tree.delete();
    }
}
