/**
 * Code that a grammar does not know, written in a way that it does. A replacement is as long as the original, so
 * nothing moves, and the tree keeps the original text.
 */
const blank = (text) => text.replace(/\S/g, " ");

/** Both sides of an `#if` stay. */
const CONDITIONS = [/^[ \t]*#[ \t]*(?:if|elif|elseif|else|endif)\b.*$/gm, blank];
/**
 * Only one side of an `#if` stays where each has the start of the same block, as in `#if A`, `if (a) {`, `#else`, `if
 * (b) {`, `#endif`.
 */
const SPLIT_BLOCKS = [
    /^[ \t]*#[ \t]*if.*\n(?:(?![ \t]*#[ \t]*(?:if|endif)).*\n)*[ \t]*#[ \t]*endif\b.*/gm,
    (group) => {
        const [head] = /^.*/.exec(group),
            end = group.search(/^[ \t]*#[ \t]*el/m),
            side = group.slice(head.length, end);
        return end < 0 || side.split("{").length === side.split("}").length
            ? group
            : blank(head) + side + blank(group.slice(end));
    },
];
/** A member of a type can end without a mark, but the grammar can't tell when the next line starts with "<". */
const TYPE_MEMBERS = [/[ \t](?=<)(?<=\n[ \t]*)/g, ";"];
/** A variable with the name `using`, which the grammar only knows from `using file = open()`. */
const USING = [/\busing\b(?!\s+[\w$])/g, "_sing"];

/**
 * `NOINLINE Lexeme next()`, `static _Thread_local state_t state` and `class API Lexer {` mislead the parser, which
 * takes the first word for a type. Spaces take its place, unless it is the type itself, as in `HANDLE file`. The parser
 * also gives up on a macro between the parameters and the body, as in `void print(char *format, ...) PRINTF_LIKE(1, 2)
 * {`, in `(CALLBACK *run)(int)`, and on `typedef __attribute__((aligned(1))) word_t loose_t;`.
 */
const TYPE = String.raw`(?!const\b|volatile\b)[A-Za-z_]\w*(?:::\w+)*(?:<(?:[^<>;{}()]|<[^<>;{}()]*>)*>)?`;
const BEFORE_TYPE = String.raw`\b(?:[A-Z][A-Z\d_]{2,}|_Thread_local|__[a-z]+(?:__)?)(?=\s+(?:(?:const|volatile)\s+)*${TYPE}(?:\s+const)?[\s*&]+[A-Za-z_~])`;
const BEFORE_CLASS_NAME = String.raw`(?<=\b(?:class|struct|union)\s+)[A-Z][A-Z\d_]{2,}(?=\s+\w+(?:\s+final)?(?:\s|\/\/.*)*[:{])`;
const BEFORE_BODY = String.raw`(?<=\)\s*)[A-Z][A-Z\d_]{2,}\([^(){};]*\)(?=\s*\{)`;
const IN_TYPEDEF = String.raw`(?<=\btypedef\s+)__attribute__\s*\(\((?:[^()]|\([^()]*\))*\)\)`;
const BEFORE_POINTER = String.raw`(?<=\(\s*)[A-Z][A-Z\d_]{2,}(?=\s*\*\s*\w+\s*\)\s*\()`;
export const NO_CODE = String.raw`^[ \t]*#(?:.*\\\r?\n)*.*|\/\*[^]*?\*\/|\/\/.*|"(?:\\[^]|[^"\\\n])*"`;
const MACROS = [
    new RegExp(`${NO_CODE}|(${BEFORE_TYPE}|${BEFORE_CLASS_NAME}|${BEFORE_BODY}|${BEFORE_POINTER}|${IN_TYPEDEF})`, "gm"),
    (all, macro) => (macro ? blank(macro) : all),
];

/** The macros that spaces take the place of: `{ index, name, isCall }`. The tree has no nodes for them. */
export const hiddenMacros = (source) =>
    [...source.matchAll(MACROS[0])]
        .filter(([, macro]) => macro)
        .map(({ index, 0: text }) => ({ index, name: /^\w+/.exec(text)[0], isCall: text.endsWith(")") }));

/**
 * In C++, `FIELD(first, 0)` on a line of its own stands for members or a statement, and `Q_OBJECT` for something else.
 * The parser takes `unsigned(a) < b` for a template, does not know `this->*run`, and ends the text of a macro at a
 * comment.
 */
const MACRO_LINE =
    /^([ \t]*[A-Z][A-Z\d_]+\((?:[^(){};]|\((?:[^(){};]|\([^(){};]*\))*\))*\)[ \t]*)\r?\n(?=\s*[\w#}~/])/gm;
const MACRO_WORD = /^[ \t]*[A-Z][A-Z\d_]{2,}(?=[ \t]*\r?\n)(?<=(?:[;{}]|^[ \t]*(?:#|\/\/).*)\s*\n.*)/gm;
const CAST = /\b(?:unsigned|signed|int|long|short|char|float|double|bool|offsetof)(?=\()/g;
const CPP = [
    SPLIT_BLOCKS,
    [MACRO_WORD, blank],
    [MACRO_LINE, "$1;"],
    [CAST, (type) => "_".repeat(type.length)],
    [/(?:->|\.)\*(?=\w)/g, (text) => "+".padEnd(text.length)],
    [
        /^[ \t]*#[ \t]*define(?:.*\\\r?\n)+/gm,
        (macro) => macro.replace(/\/\*[^]*?\*\//g, (comment) => comment.replace(/[^\s\\]/g, " ")),
    ],
];

/** `@Inject constructor` on a line of its own, in Kotlin. */
const CONSTRUCTOR_BELOW =
    /(\bclass\s+\w+(?:<[^{}()]*>)?)(\s*\n(?:\s|@[\w.]+(?:\([^()]*\))?|\/\*(?:(?!\*\/)[^])*\*\/|\/\/.*|\b(?:actual|internal|private|protected|public)\b)*\bconstructor)(?=\s*\()/g;

/** What a grammar reads as something else, without an error. */
const MISREAD = {
    c: [MACROS],
    cpp: [MACROS],
    cuda: [MACROS],
    // The start of a class up to `by api`. Otherwise `class Cache(api: Api) : Api by api { … }` has a call `api { … }`.
    kotlin: [
        [
            /((?:\bclass\s+\w+|\bobject\b)(?:(?!\b(?:val|var|fun)\b)[^{}()]|\((?:[^()]|\([^()]*\))*\))*\bby\s+[\w.]+(?:\([^()]*\))?)\s(?=\s*\{)/g,
            "$1,",
        ],
    ],
};

/** What a grammar can't read. This only counts when fewer lines are left that can't be parsed. */
const REWRITES = {
    c: [SPLIT_BLOCKS],
    c_sharp: [CONDITIONS],
    cpp: CPP,
    cuda: CPP,
    kotlin: [
        [
            /\bfun(?=\s+interface\s+\w)|\b(?:actual|expect)(?=\s+(?:(?!class\b|interface\b|object\b)\w+\s+)*(?:val|var|constructor)\b)/g,
            blank,
        ],
        [CONSTRUCTOR_BELOW, (_all, start, below) => start + blank(below)],
        // Otherwise a branch such as `in 1..9 ->` continues the expression before it.
        [/\n(?=[ \t]*!?in\b[^\n]*->)/g, ";"],
    ],
    // `#expect(…)` becomes a call of `expect`.
    swift: [CONDITIONS, [/#(?:un)?available\([^)]*\)/g, (text) => "true".padEnd(text.length)], [/#(?=[A-Za-z])/g, " "]],
    tsx: [TYPE_MEMBERS, USING],
    typescript: [TYPE_MEMBERS, USING],
};

/** The source for the parser. `isBroken` says that the grammar could not read all of it. */
export function rewrite(source, language, isBroken) {
    const changes = [...(MISREAD[language] ?? []), ...(isBroken ? (REWRITES[language] ?? []) : [])];
    return changes.reduce((text, [from, to]) => text.replace(from, to), source);
}
