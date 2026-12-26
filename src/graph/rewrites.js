/**
 * Code that a grammar does not know, written in a way that it does. A replacement is as long as the original, so nothing
 * moves, and the tree keeps the original text. It only counts when fewer lines are left that can't be parsed.
 */
const blank = (text) => " ".repeat(text.length);

/** Both sides of an `#if` stay. */
const CONDITIONS = [/^[ \t]*#[ \t]*(?:if|elif|elseif|else|endif)\b.*$/gm, blank];
/** A member of a type can end without a mark, but the grammar can't tell when the next line starts with "<". */
const TYPE_MEMBERS = [/[ \t](?=<)(?<=\n[ \t]*)/g, ";"];

const REWRITES = {
    c_sharp: [CONDITIONS],
    kotlin: [
        [/\b(?:actual|expect)(?= (?:\w+ )*(?:val|var|constructor)\b)/g, blank],
        [/(?<=\bclass \w+(?:<[^\n]*>)?)\n(?=(?:@?\w+ +)*constructor\b)/g, " "],
        [/\n(?=[ \t]*!?in\b[^\n]*->)/g, ";"], // Otherwise a branch such as `in 1..9 ->` continues the expression before it.
    ],
    // `#expect(…)` becomes a call of `expect`.
    swift: [CONDITIONS, [/#(?:un)?available\([^)]*\)/g, (text) => "true".padEnd(text.length)], [/#(?=[A-Za-z])/g, " "]],
    tsx: [TYPE_MEMBERS],
    typescript: [TYPE_MEMBERS],
};

/** The lines that could not be parsed, and the tokens that the grammar had to make up. */
function brokenLines(node) {
    if (node.type === "ERROR") return node.endPosition.row - node.startPosition.row + 1;
    if (!node.children.length) return node.startIndex === node.endIndex ? 1 : 0;
    return node.children.reduce((sum, child) => sum + brokenLines(child), 0);
}

/** `parse(text, source)` makes the tree of a text, and gives it the text and the lines of `source`. */
export function parseRewritten(parse, source, language) {
    const root = parse(source, source);
    if (!root?.hasError || !REWRITES[language]) return root;
    const rewritten = REWRITES[language].reduce((text, [from, to]) => text.replace(from, to), source);
    const retried = rewritten === source ? null : parse(rewritten, source);
    return retried && (!retried.hasError || brokenLines(retried) < brokenLines(root)) ? retried : root;
}
