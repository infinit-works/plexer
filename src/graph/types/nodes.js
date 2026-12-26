/** Short names for what every language table asks of a syntax node. A missing node has no children and no fields. */
export const named = (node) => node?.namedChildren ?? [];
export const field = (node, name) => node?.childForFieldName(name);

/** A child by its field, by its position among the named children where the grammar gives it no field, or by a function. */
export const part = (node, key) => (typeof key === "function" ? key(node) : typeof key === "number" ? node?.namedChildren.at(key) : node?.childForFieldName(key)) ?? null;

/** The place of a node in a list with commas. A part without a name counts, as in `const [, second] = pair`. */
export const positionOf = (node) => node.parent.children.filter((c) => c.type === "," && c.startIndex < node.startIndex).length;

/** The values after `return` in the body of a function, not those of functions inside. What yields values returns none of them. */
export function returnedIn(body) {
    const values = [], pending = [...named(body)];
    for (const child of pending) {
        if (/^yield/.test(child.type)) return [];
        if (child.type === "return_statement") values.push(...child.namedChildren.slice(0, 1));
        else if (!/function|lambda|class|method/.test(child.type)) pending.push(...child.namedChildren);
    }
    return values;
}
