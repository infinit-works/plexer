/**
 * What the members of lists, maps, streams and optional values from outside the repository give. The names that most
 * languages share are here, the others in the file of each language. What a member that is in no table gives stays a
 * guess.
 */
/** A value of a type from outside, or the type itself. */
export const outside = (name, ...args) => ({ isOutside: true, name, ...(args.length ? { args } : {}) });
export const listOf = (...args) => ({ isOutside: true, args });
/** An element of something from outside that may be there. What comes out of it is a guess too. */
export const guessed = (value, isGuess) =>
    isGuess && value && !value.isGuess ? { ...value, isGuess: true, isInferred: true } : value;
const NOTHING = { isOutside: true },
    UNKNOWN = { isOutside: true, result: null };

/** The same rule for several names. */
export const always = (names, give) => Object.fromEntries(names.split(" ").map((name) => [name, give]));
/** One that only counts for a value whose type arguments are known. */
export const each = (names, give) => always(names, (value) => (value.args ? give(value) : null));

/** A map has its keys first, and what it holds is a value. */
export const element = ({ args }) => args.at(-1) ?? UNKNOWN;
export const elements = ({ args }) => listOf(args.at(-1));
export const key = ({ args }) => (args.length === 2 && args[0]) || UNKNOWN;
export const same = (value) => ({ ...value, name: undefined });
export const pairs = (value) => (value.args.length === 2 ? listOf(entry(value)) : same(value));
/** Lists of the same elements, as from `chunked`. */
export const parts = (value) => listOf(pairs(value));
/** What `map` or a loop gets from a value: of a map that is a key with its value. */
export const entry = (value) => (value.args.length === 2 ? listOf(...value.args) : element(value));
/** What a function gives for each element is only known where the code of the call is. See `mapped`. */
export const others = () => listOf(null);
/** What `groupBy(key)` gives. With a second function, the groups have what that makes of the elements. */
export const grouped = (give) => (value) => ({
    ...others(),
    byArgument: (_key, { args }) => (args.length === 1 ? give(value) : listOf(null)),
});
export const nothing = () => NOTHING;

export const COMMON_MEMBERS = {
    ...each("at current find findLast first get getOrDefault last next pop previous remove shift value", element),
    ...each(
        "add clone concat copy distinct filter iterator limit peek reverse reversed set skip slice sort sorted splice stream toList toReversed toSorted",
        same,
    ),
    ...each("values", elements),
    ...each("keys", ({ args }) => listOf(args.length === 2 ? args[0] : null)),
    ...each("key", key),
    ...each("entries items", (value) =>
        value.args.length === 2 ? pairs(value) : listOf({ tuple: [null, ...value.args] }),
    ),
    ...each("flatMap map", others),
    ...each("fold reduce", ({ args }) => ({ ...NOTHING, takes: [null, args.at(-1)] })),
    ...each(
        "addAll all any append clear contains count delete every extend forEach has hasNext includes indexOf insert isEmpty join length push put size some toString",
        nothing,
    ),
};

/** The result of a call: a list of what `passed` gives if the call is one such as `users.map(passed)`. */
export function mapped(result, name, passed, t, type) {
    if (
        !passed ||
        !/^(?:and_then|(?:filter|flat)_?[mM]ap|find_map|map|Select(?:Many)?|then(?:Apply|Compose))$/.test(name)
    )
        return result;
    const given = t.call(t.of(passed));
    return t.mapped(result, /^(?:map|Select|thenApply)$/.test(name) ? given : t.item(given), type);
}
