/** Short names for what every language table asks of a syntax node. A missing node has no children and no fields. */
export const named = (node) => node?.namedChildren ?? [];
export const field = (node, name) => node?.childForFieldName(name);

/** A child by its field, or by its position among the named children where the grammar gives it no field. A function finds any other node. */
export const part = (node, key) => (typeof key === "function" ? key(node) : typeof key === "number" ? node?.namedChildren.at(key) : node?.childForFieldName(key)) ?? null;

/** The place of a node in a list with commas. A part without a name counts, as in `const [, second] = pair`. */
export const positionOf = (node) => node.parent.children.filter((c) => c.type === "," && c.startIndex < node.startIndex).length;
