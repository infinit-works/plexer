/** Tells a question about this code from one about something else, by the words the best matches share with it. */
import { searchWords } from "./words.js";

/** Words of a lookup ("who calls", "how does"). They never name the thing looked for. */
export const LOOKUP_WORDS = new Set("who what where which show explain find me calls call called callers callees uses users of used defined definition implementation work works flow path trace reach reaches between does do how is are the a an to from and".split(" "));
/** Words that shape a sentence without naming anything in the code. They rank, but do not count as a match. */
const PROSE = `about after again all along also another any anyone app application around away back because been before being both but
came code codebase come comes could describe during each either else end ends ending even every exact exactly explain far few follow fully gets getting give given goes
going gone happen happened happens have having here how however if in include includes including inside instead into its itself just keep keeps kind know later let like
look made make makes making many may might more most much must need needs never now off often one ones only other others our out over own part people person project
put rather repo repository same see several should since so some someone something soon still such take takes tell than that their them themselves then there these they
thing things this those though thus together too turn turns two under until up upon us very want was way ways well went were what whatever when whenever where
whether which whichever while whole whose why will within without would yet you your`.split(/\s+/);
const FILLER = new Set([...LOOKUP_WORDS, ...PROSE].flatMap(searchWords));

/** Shares of the question the prompt hook asks for before it shows a place. */
export const STRONG_FLOOR = 0.1, HIGH_FLOOR = 0.5;

/** A question is about this code when one of the best places has this many of its telling words, or this share of their weight. */
const MANY_WORDS = 3, MUCH_WEIGHT = 0.3, PLACES_CHECKED = 10;

/**
 * @param {{ node: object, matched: Set<string> }[]} places Best first.
 * @param {Map<string, number>} rarity Weight of each word of the question.
 * @returns {{ coverage: number, coverageStrong: number, isRelevant: boolean }} The largest share of the question's
 *   weight that one of the best places has anywhere, and in its name or path.
 */
export function relevance(places, rarity) {
    const telling = [...rarity].filter(([word]) => !FILLER.has(word)), total = telling.reduce((sum, [, weight]) => sum + weight, 0);
    let coverage = 0, coverageStrong = 0, isRelevant = false;
    for (const { node, matched } of total ? places.slice(0, PLACES_CHECKED) : []) {
        const naming = new Set(searchWords(`${node.name} ${node.owner ?? ""} ${node.path}`));
        const shared = telling.filter(([word]) => matched.has(word));
        const share = (words) => words.reduce((sum, [, weight]) => sum + weight, 0) / total;
        coverage = Math.max(coverage, share(shared));
        coverageStrong = Math.max(coverageStrong, share(shared.filter(([word]) => naming.has(word))));
        isRelevant ||= shared.length >= MANY_WORDS || share(shared) >= MUCH_WEIGHT;
    }
    return { coverage, coverageStrong, isRelevant };
}
