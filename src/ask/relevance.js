/** Which words of a question say what it is about, and whether the best matches have enough of them. */
import { codeNames, isCompound, nameWords, searchWords } from "./words.js";

/** Words of a lookup ("who calls", "how does"). They never name the thing looked for. */
export const LOOKUP_WORDS = new Set(
    "who what where which show explain find me calls call called callers callees uses users of used defined definition implementation work works flow path trace reach reaches between does do how is are the a an to from and".split(
        " ",
    ),
);
/** Words that shape a sentence and rarely name code. One form of a word is enough. */
const PROSE =
    `about after again all along also another any anybody anyone anything app application around away back because been before being both but came code codebase come could describe during each either
else end even every everybody everyone everything exact exactly explain far few fully get gets give given goes going gone happen has here however if include inside instead its itself just keep kind know
later let like look made make many may might more most much must need never nobody none nothing now off often one only other our out over own part people person project put rather repo repository same see several should
since so some someone something soon still such take tell than their them themselves then there these they thing those though thus together too turn two under until
up upon us very want was way well went were whatever whenever wherever whether whichever while whole whose will within without would yet you your`.split(
        /\s+/,
    );
const NOUNS_IN_CODE = new Set(["users", "flow", "path", "trace"]);
const EVERYDAY = new Set([...LOOKUP_WORDS, ...PROSE].filter((word) => !NOUNS_IN_CODE.has(word)).flatMap(searchWords));

/** A pasted log can be long, and the request stands before it. */
export const MAX_QUESTION = 4000;

/**
 * Splits the words of a question into those that say what it is about and everyday words. An everyday word is telling
 * when the question writes it as code or has no others.
 * @returns {{ telling: Set<string>, everyday: Set<string>, exact: Set<string>, isVague: boolean }} `exact` has the
 * words written as code.
 */
export function wordsOfQuestion(question) {
    const text = question.replace(/\b\w+n['’]t\b|['’](?:ll|re|ve)\b/g, " ");
    const words = nameWords(text),
        exact = new Set([...codeNames(text)].flatMap(nameWords));
    const telling = new Set(words.filter((word) => exact.has(word) || !EVERYDAY.has(word)));
    if (!telling.size) return { telling: new Set(words), everyday: telling, exact, isVague: true };
    return { telling, everyday: new Set(words.filter((word) => !telling.has(word))), exact, isVague: false };
}

/**
 * A question is about this code when one of the best places has this share of its words' weight, or half of that and
 * several words.
 */
const MUCH_WEIGHT = 0.3,
    SOME_WEIGHT = 0.15,
    SEVERAL_WORDS = 3,
    PLACES_CHECKED = 10;

/** Starts the list of places when none of them is likely to be the answer. */
export const NO_GOOD_MATCH = "Nothing in this code matches the question well. Closest:";

/** Says which words were taken for typos. Empty when none were. */
export function correctionNote({ corrected }) {
    return corrected.size
        ? `Not in this code as written, so read as typos: ${[...corrected].map(([asked, word]) => `"${asked}" as "${word}"`).join(", ")}.`
        : "";
}

/**
 * @param {{ ranked: object[], rarity: Map<string, number>, corrected: Map<string, string>, isVague: boolean, named:
 * string[], size: number }} ranking From `rank`.
 * @param {{ node: object, matched: Set<string> }[]} [places] The ones to judge by, best first.
 * @returns {{ coverage: number, coverageStrong: number, isRelevant: boolean, isClear: boolean }} The largest share of
 * the
 *   question's weight that one of the best places has anywhere, and in its name or path. A clear question names a
 *   symbol,
 *   or the words it shares with one place are together so rare that they single it out. "Run the tests" is not clear.
 */
export function relevance({ ranked, rarity, corrected, isVague, named, size }, places = ranked) {
    const words = [...rarity],
        total = words.reduce((sum, [, weight]) => sum + weight, 0),
        guessed = new Set(corrected.values());
    const shareOf = (some) => some.reduce((sum, [, weight]) => sum + weight, 0) / total;
    const isEnough = (node, matched, shared) => {
        if (isCompound(node.name) && named.includes(node.name)) return true;
        // Only everyday words: one of them has to be the name.
        if (isVague) return nameWords(node.name).every((word) => matched.has(word));
        return (
            shared.some(([word]) => !guessed.has(word)) &&
            shareOf(shared) >= (shared.length >= SEVERAL_WORDS ? SOME_WEIGHT : MUCH_WEIGHT)
        );
    };
    let coverage = 0,
        coverageStrong = 0,
        isRelevant = false,
        isClear = false;
    for (const { node, matched } of total ? places.slice(0, PLACES_CHECKED) : []) {
        const naming = new Set(searchWords(`${node.name} ${node.owner ?? ""} ${node.path}`)),
            shared = words.filter(([word]) => matched.has(word));
        coverage = Math.max(coverage, shareOf(shared));
        coverageStrong = Math.max(coverageStrong, shareOf(shared.filter(([word]) => naming.has(word))));
        isRelevant ||= isEnough(node, matched, shared);
        isClear ||= named.length > 0 || (!isVague && shareOf(shared) * total >= Math.log(size));
    }
    return { coverage, coverageStrong, isRelevant, isClear: isRelevant && isClear };
}
