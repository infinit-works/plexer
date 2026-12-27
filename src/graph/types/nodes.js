/** Short names for what every language table asks of a syntax node. A missing node has no children and no fields. */
export const named = (node) => node?.namedChildren ?? [];
export const field = (node, name) => node?.childForFieldName(name);

/** The first child of one of these types. */
export const child = (node, ...types) => named(node).find(({ type }) => types.includes(type));

/** What a node with one child means: the `a` in `(a)`. */
export const inner = (node, t) => t.of(node.namedChildren[0]);

/**
 * A child by its field, by its position among the named children where the grammar gives it no field, or by a function.
 */
export const part = (node, key) =>
    (typeof key === "function"
        ? key(node)
        : typeof key === "number"
          ? node?.namedChildren.at(key)
          : node?.childForFieldName(key)) ?? null;

const BLOCK = /block$|clause$|_list$|^case_|^(?:compound|expression)_statement$|^(?:body|else|switch|then|when)/;
/** How the code leaves a block or a branch at its end: "return" for `{ log(); return user; }`. */
export function exitOf(node) {
    const [exit] = /^(?:break|continue|raise|return|throw)/.exec(node?.type) ?? [];
    return exit ?? (BLOCK.test(node?.type) ? exitOf(node.namedChildren.at(-1)) : undefined);
}

/** The place of a node in a list with commas. A part without a name counts, as in `const [, second] = pair`. */
export const positionOf = (node) =>
    node.parent.children.filter((c) => c.type === "," && c.startIndex < node.startIndex).length;

/**
 * The values after `return` in the body of a function, not those of functions inside. What yields values returns none
 * of them.
 */
export function returnedIn(body) {
    const values = [],
        pending = [...named(body)];
    for (const child of pending) {
        if (/^yield/.test(child.type)) return [];
        if (child.type === "return_statement") values.push(...child.namedChildren.slice(0, 1));
        else if (!/function|lambda|class|method/.test(child.type)) pending.push(...child.namedChildren);
    }
    return values;
}
