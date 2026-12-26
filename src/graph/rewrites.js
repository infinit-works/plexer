/**
 * Code that a grammar does not know, written in a way that it does. A replacement is as long as the original, so nothing
 * moves, and the tree keeps the original text.
 */
const blank = (text) => text.replace(/\S/g, " ");

/** Both sides of an `#if` stay. */
const CONDITIONS = [/^[ \t]*#[ \t]*(?:if|elif|elseif|else|endif)\b.*$/gm, blank];
/** A member of a type can end without a mark, but the grammar can't tell when the next line starts with "<". */
const TYPE_MEMBERS = [/[ \t](?=<)(?<=\n[ \t]*)/g, ";"];

/** A macro before a declaration, as in `LUA_API int lua_type(lua_State* L);` */
const MACRO = [/(?<=^[ \t]*(?:(?:static|extern|inline|typedef|const)[ \t]+)*)[A-Z][A-Z0-9]*_[A-Z0-9_]+(?=[ \t]+[a-zA-Z_][\w:]*(?:<[^\n;{]*>)?[ \t*&]+[(\w])/gm, blank];

/** `@Inject constructor` on a line of its own, in Kotlin. */
const CONSTRUCTOR_BELOW = /(\bclass\s+\w+(?:<[^{}()]*>)?)(\s*\n(?:\s|@[\w.]+(?:\([^()]*\))?|\/\*(?:(?!\*\/)[^])*\*\/|\/\/.*|\b(?:actual|internal|private|protected|public)\b)*\bconstructor)(?=\s*\()/g;

/** What a grammar reads as something else, without an error. */
const MISREAD = {
    // The start of a class up to `by api`. Otherwise `class Cache(api: Api) : Api by api { … }` has a call `api { … }`.
    kotlin: [[/((?:\bclass\s+\w+|\bobject\b)(?:(?!\b(?:val|var|fun)\b)[^{}()]|\((?:[^()]|\([^()]*\))*\))*\bby\s+[\w.]+(?:\([^()]*\))?)\s(?=\s*\{)/g, "$1,"]],
};

/** What a grammar can't read. This only counts when fewer lines are left that can't be parsed. */
const REWRITES = {
    c: [MACRO],
    cpp: [MACRO],
    c_sharp: [CONDITIONS],
    kotlin: [
        [/\bfun(?=\s+interface\s+\w)|\b(?:actual|expect)(?=\s+(?:\w+\s+)*(?:val|var|constructor)\b)/g, blank],
        [CONSTRUCTOR_BELOW, (_all, start, below) => start + blank(below)],
        [/\n(?=[ \t]*!?in\b[^\n]*->)/g, ";"], // Otherwise a branch such as `in 1..9 ->` continues the expression before it.
    ],
    // `#expect(…)` becomes a call of `expect`.
    swift: [CONDITIONS, [/#(?:un)?available\([^)]*\)/g, (text) => "true".padEnd(text.length)], [/#(?=[A-Za-z])/g, " "]],
    tsx: [TYPE_MEMBERS],
    typescript: [TYPE_MEMBERS],
};

/** The source for the parser. `isBroken` says that the grammar could not read all of it. */
export function rewrite(source, language, isBroken) {
    const changes = [...(MISREAD[language] ?? []), ...(isBroken ? REWRITES[language] ?? [] : [])];
    return changes.reduce((text, [from, to]) => text.replace(from, to), source);
}
