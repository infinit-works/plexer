/** Short names for what every language table asks of a syntax node. A missing node has no children and no fields. */
export const named = (node) => node?.namedChildren ?? [];
export const field = (node, name) => node?.childForFieldName(name);

/** The place of a node in a list with commas. A part without a name counts, as in `const [, second] = pair`. */
export const positionOf = (node) => node.parent.children.filter((c) => c.type === "," && c.startIndex < node.startIndex).length;
