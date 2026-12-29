/** Which words of a question say what it is about, and whether the best matches have enough of them. */
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { codeNames, isCompound, nameWords, searchWords } from "./words.js";

/** Words of a lookup ("who calls", "how does"). They never name the thing looked for. */
export const LOOKUP_WORDS = new Set(
    "who what where which show explain find me calls call called callers callees uses users of used defined definition implementation work works flow path trace reach reaches between does do how is are the a an to from and".split(
        " ",
    ),
);
/** Words that shape a sentence and rarely name code. One form of a word is enough. */
const PROSE =
    `about above actually after again all along already although always am another any anybody anyone anything anyway anywhere app application arent around away back basically because became become becomes been before being believe below big both but came cannot cant certain code codebase come could couldnt currently describe did didnt doing done dont doesnt during each either
else end especially even every everybody everyone everything everywhere exact exactly explain far feel feels few fine folks fully generally get gets give given go goes going gone guess had hadnt happen happened has hasnt hate have havent having hello her hers here heres hey his however if include inside instead isnt itd its itself ive just keep kept kind know
later let like look lot lots love made make many may maybe meanwhile might mine more most much must my need needed never no nobody none normally not nothing now nowhere off often okay one only other otherwise our ours out over own part people perhaps person please prefer probably put quite rather really recently repo repository said same say says see seem seemed seems several should shouldnt
simply since small so some somebody somehow someone something sometimes somewhere soon sorry specifically still stuff such suppose sure take tell than thank thanks thats their theirs them themselves then there theres therefore these they theyre thing those though thought thus together too truly turn two under unless until
up upon us usually very want wanted was wasnt way well went were werent whatever whats whenever wherever whether whereas whichever while whole whos whose will wish within without wont would wouldnt yet you youre your yours`.split(
        /\s+/,
    );
const NOUNS_IN_CODE = new Set(["users", "flow", "path", "trace"]);
const EVERYDAY = new Set([...LOOKUP_WORDS, ...PROSE].filter((word) => !NOUNS_IN_CODE.has(word)).flatMap(searchWords));

/** A pasted log can be long, and the request stands before it. */
export const MAX_QUESTION = 4000;

const GENERIC_REPO_SEGMENTS = new Set([
    "src",
    "lib",
    "cli",
    "api",
    "web",
    "app",
    "core",
    "sdk",
    "ui",
    "pkg",
    "js",
    "ts",
    "py",
    "go",
    "rs",
    "dev",
    "test",
    "tests",
    "repo",
    "project",
    "workspace",
    "service",
    "server",
    "client",
    "main",
    "master",
    "worktree",
    "branch",
    "feat",
    "fix",
    "wip",
]);
const TEMP_DIR_SUFFIX_RE = /-[A-Za-z0-9]{6,}$/;

/**
 * Stemmed words from a repository directory's basename (e.g. `plexer` inside `/path/to/plexer`) so high-level
 * discussion mentioning the repo name does not inflate Turn-0 relevance. Skips random `mkdtemp` root directories.
 * @param {string | null | undefined} dir
 * @returns {Set<string>}
 */
export function repoNameWords(dir) {
    if (!dir || typeof dir !== "string") return new Set();
    const abs = resolve(dir);
    const base = basename(abs);
    if (!base || base === "." || base === "/" || base.startsWith(".")) return new Set();
    if (dirname(abs) === resolve(tmpdir()) && TEMP_DIR_SUFFIX_RE.test(base)) return new Set();
    const segments = base.split(/[-_.\s]+/).filter(Boolean);
    const words = new Set();
    for (const seg of segments) {
        if (segments.length > 1 && GENERIC_REPO_SEGMENTS.has(seg.toLowerCase())) continue;
        for (const w of searchWords(seg)) if (w.length >= 2) words.add(w);
    }
    return words;
}

/**
 * Splits the words of a question into those that say what it is about and everyday words. An everyday word is telling
 * when the question writes it as code or has no others. Repo-basename words are discounted to everyday unless written
 * as code or they are the only telling words.
 * @param {string} question
 * @param {{ repoWords?: Set<string> | Iterable<string> }} [opts]
 * @returns {{ telling: Set<string>, everyday: Set<string>, exact: Set<string>, isVague: boolean }} `exact` has the
 * words written as code.
 */
export function wordsOfQuestion(question, opts = {}) {
    const text = question.replace(/\b\w+n['’]t\b|['’](?:ll|re|ve)\b/g, " ");
    const words = nameWords(text),
        exact = new Set([...codeNames(text)].flatMap(nameWords));
    const repoWords = opts.repoWords ? new Set(opts.repoWords) : null;
    const telling = new Set(words.filter((word) => exact.has(word) || !EVERYDAY.has(word)));
    if (repoWords?.size && telling.size > 1) {
        const nonRepo = [...telling].filter((word) => exact.has(word) || !repoWords.has(word));
        if (nonRepo.length) {
            for (const word of [...telling]) {
                if (!exact.has(word) && repoWords.has(word)) telling.delete(word);
            }
        }
    }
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
    STRONG_WORDS = 4,
    STRONG_LOG_FACTOR = 2.5,
    PLACES_CHECKED = 10;

const NUMERIC_LITERAL = /^\d+(?:[a-z]{1,2})?$/i;
const UNIT_LITERAL = /^\d+(?:ms|us|ns|px|kb|mb|gb|[smh])$/i;
const MIXED_ALNUM_LITERAL = /^(?:[a-z]+\d+[a-z\d]*|\d+[a-z]+\d+[a-z\d]*)$/i;

/** Message returned when nothing in the repository matches the question well. */
export const NO_GOOD_MATCH = "Nothing in this code matches the question well.";

/** Says which words were taken for typos. Empty when none were. */
export function correctionNote({ corrected }) {
    return corrected.size
        ? `Not in this code as written, so read as typos: ${[...corrected].map(([asked, word]) => `"${asked}" as "${word}"`).join(", ")}.`
        : "";
}

/** Filters out unit/numeric/mixed-alphanumeric OOV literals from the rarity denominator when real words exist. */
export function effectiveRarityWords(rarity, size) {
    const words = [...rarity],
        maxIdf = Math.log(1 + Math.max(1, size)),
        nonLiteral = words.filter(
            ([word, weight]) =>
                !UNIT_LITERAL.test(word) &&
                !(weight >= maxIdf - 1e-9 && (NUMERIC_LITERAL.test(word) || MIXED_ALNUM_LITERAL.test(word))),
        );
    return nonLiteral.length ? nonLiteral : words;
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
export function relevance({ ranked, rarity, corrected, isVague, named, size }, places = ranked, opts = {}) {
    const words = [...rarity],
        denomWords = effectiveRarityWords(rarity, size),
        total = denomWords.reduce((sum, [, weight]) => sum + weight, 0),
        guessed = new Set(corrected.values()),
        logSize = Math.log(Math.max(2, size)),
        hasTopLevelMatch = typeof opts?.hasTopLevelMatch === "function" ? opts.hasTopLevelMatch : null;
    const weightOf = (some) => some.reduce((sum, [, weight]) => sum + weight, 0);
    const shareOf = (some) => (total ? weightOf(some) / total : 0);
    const isEnough = (node, matched, exact, hasNaming, strongShare, naming) => {
        if (isCompound(node.name) && named.includes(node.name)) return true;
        // Only everyday words: one of them has to be the name.
        if (isVague) return nameWords(node.name).every((word) => matched.has(word));
        if (!exact.length) return false;
        const exactShare = shareOf(exact);
        const isWholeFile = node.id === node.path;
        if (isWholeFile) {
            if (exactShare >= MUCH_WEIGHT) return true;
            if (exact.length >= SEVERAL_WORDS && exactShare >= SOME_WEIGHT && hasNaming) return true;
            const hasTopCode = hasTopLevelMatch
                ? hasTopLevelMatch(node.path)
                : exact.some(([word]) => !naming.has(word));
            return (
                hasTopCode &&
                exact.length >= 2 &&
                hasNaming &&
                exactShare >= 0.22 &&
                strongShare >= 0.18 &&
                weightOf(exact) >= Math.max(logSize, 4.2)
            );
        }
        if (exactShare >= (exact.length >= SEVERAL_WORDS ? SOME_WEIGHT : MUCH_WEIGHT)) return true;
        // Strong 2-word match where at least one rare word names the symbol or its path.
        if (
            exact.length >= 2 &&
            hasNaming &&
            exactShare >= 0.22 &&
            strongShare >= 0.1 &&
            (weightOf(exact) >= Math.max(logSize, 4) || strongShare >= 0.18)
        )
            return true;
        // Long detailed questions can dilute total weight while still strongly matching one domain symbol.
        return (
            exact.length >= STRONG_WORDS &&
            hasNaming &&
            exactShare >= 0.12 &&
            weightOf(exact) >= STRONG_LOG_FACTOR * Math.max(logSize, 4)
        );
    };
    let coverage = 0,
        coverageStrong = 0,
        isRelevant = false,
        isClear = false;
    for (const { node, matched } of total ? places.slice(0, PLACES_CHECKED) : []) {
        const naming = new Set(searchWords(`${node.name} ${node.owner ?? ""} ${node.path}`)),
            shared = words.filter(([word]) => matched.has(word)),
            exact = shared.filter(([word]) => !guessed.has(word)),
            namingExact = exact.filter(([word]) => naming.has(word)),
            hasNaming = namingExact.length > 0,
            strongShare = shareOf(namingExact),
            isWholeFile = node.id === node.path;
        coverage = Math.max(coverage, shareOf(exact));
        coverageStrong = Math.max(coverageStrong, strongShare);
        const enough = isEnough(node, matched, exact, hasNaming, strongShare, naming);
        isRelevant ||= enough;
        if (enough) {
            const exactWeight = weightOf(exact);
            const clearHere =
                named.length > 0 ||
                (!isVague &&
                    ((exactWeight >= logSize && (!isWholeFile || shareOf(exact) >= MUCH_WEIGHT || hasNaming)) ||
                        (size >= 50 &&
                            !isWholeFile &&
                            hasNaming &&
                            shareOf(exact) >= 0.35 &&
                            exactWeight >= 0.72 * logSize &&
                            (exact.length >= 2 || strongShare >= 0.35))));
            isClear ||= clearHere;
        }
    }
    return { coverage, coverageStrong, isRelevant, isClear: isRelevant && isClear };
}
