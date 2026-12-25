/** Which words of a question say what it is about, and whether the best matches have enough of them. */
import { codeNames, nameWords, searchWords } from "./words.js";

/** Words of a lookup ("who calls", "how does"). They never name the thing looked for. */
export const LOOKUP_WORDS = new Set("who what where which show explain find me calls call called callers callees uses users of used defined definition implementation work works flow path trace reach reaches between does do how is are the a an to from and".split(" "));
/** Words that shape a sentence without naming anything in the code. */
const PROSE = `about after again all along also another any anyone app application around away back because been before being both but
came code codebase come comes could describe during each either else end ends ending even every exact exactly explain far few follow fully gets getting give given goes
going gone happen happened happens have having here how however if in include includes including inside instead into its itself just keep keeps kind know later let like
look made make makes making many may might more most much must need needs never now off often one ones only other others our out over own part people person project
put rather repo repository same see several should since so some someone something soon still such take takes tell than that their them themselves then there these they
thing things this those though thus together too turn turns two under until up upon us very want was way ways well went were what whatever when whenever where
whether which whichever while whole whose why will within without would yet you your`.split(/\s+/);
const FILLER = new Set([...LOOKUP_WORDS, ...PROSE].flatMap(searchWords));

/** A pasted log can be long, and the request stands before it. */
const MAX_QUESTION = 4000;

/**
 * The words to search for. Everyday words are left out unless the question writes them as code or has no others.
 * @returns {{ words: Set<string>, exact: Set<string>, isVague: boolean }} `exact` has the words that are written as code.
 */
export function tellingWords(question) {
    const text = question.slice(0, MAX_QUESTION).replace(/\b\w+n['’]t\b|['’](?:ll|re|ve)\b/g, " ");
    const all = new Set(nameWords(text)), exact = new Set([...codeNames(text)].flatMap(nameWords));
    const words = new Set([...all].filter((word) => exact.has(word) || !FILLER.has(word)));
    return words.size ? { words, exact, isVague: false } : { words: all, exact, isVague: true };
}

/** Shares of the question the prompt hook asks for before it shows a place. */
export const STRONG_FLOOR = 0.1, HIGH_FLOOR = 0.5;

/** A question is about this code when one of the best places has this share of its words' weight, or half of that and several words. */
const MUCH_WEIGHT = 0.3, SOME_WEIGHT = 0.15, SEVERAL_WORDS = 3, PLACES_CHECKED = 10;

/**
 * @param {{ node: object, matched: Set<string> }[]} places Best first.
 * @param {Map<string, number>} rarity Weight of each word searched for.
 * @param {boolean} isVague The question has only everyday words, so a place has to be named by them.
 * @returns {{ coverage: number, coverageStrong: number, isRelevant: boolean }} The largest share of the question's
 *   weight that one of the best places has anywhere, and in its name or path.
 */
export function relevance(places, rarity, isVague) {
    const words = [...rarity], total = words.reduce((sum, [, weight]) => sum + weight, 0);
    let coverage = 0, coverageStrong = 0, isRelevant = false;
    for (const { node, matched } of total ? places.slice(0, PLACES_CHECKED) : []) {
        const naming = new Set(searchWords(`${node.name} ${node.owner ?? ""} ${node.path}`));
        const shared = words.filter(([word]) => matched.has(word));
        const share = (some) => some.reduce((sum, [, weight]) => sum + weight, 0) / total;
        coverage = Math.max(coverage, share(shared));
        coverageStrong = Math.max(coverageStrong, share(shared.filter(([word]) => naming.has(word))));
        isRelevant ||= isVague ? nameWords(node.name).every((word) => matched.has(word)) : share(shared) >= (shared.length >= SEVERAL_WORDS ? SOME_WEIGHT : MUCH_WEIGHT);
    }
    return { coverage, coverageStrong, isRelevant };
}
