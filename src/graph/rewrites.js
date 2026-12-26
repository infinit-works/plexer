/**
 * Code that a grammar does not know, written in a way that it does. A replacement is as long as the original, so nothing
 * moves, and the tree keeps the original text. It only counts when fewer lines are left that can't be parsed.
 */
const blank = (text) => " ".repeat(text.length);

/** Both sides of an `#if` stay. */
const CONDITIONS = [/^[ \t]*#[ \t]*(?:if|elif|elseif|else|endif)\b.*$/gm, blank];
/** A member of a type can end without a mark, but the grammar can't tell when the next line starts with "<". */
const TYPE_MEMBERS = [/[ \t](?=<)(?<=\n[ \t]*)/g, ";"];

/** A macro before a declaration, as in `LUA_API int lua_type(lua_State* L);` */
const MACRO = [/(?<=^[ \t]*(?:(?:static|extern|inline|typedef|const)[ \t]+)*)[A-Z][A-Z0-9]*_[A-Z0-9_]+(?=[ \t]+[a-zA-Z_][\w:]*(?:<[^\n;{]*>)?[ \t*&]+[(\w])/gm, blank];

const REWRITES = {
    c: [MACRO],
    cpp: [MACRO],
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

/** The source with everything rewritten that its grammar does not know, or null when there is nothing to rewrite. */
export function rewrite(source, language) {
    const text = (REWRITES[language] ?? []).reduce((before, [from, to]) => before.replace(from, to), source);
    return text === source ? null : text;
}
