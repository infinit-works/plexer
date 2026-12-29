/** Tells the agent where to look for what the user asks, when the index clearly has it. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { repoNameWords, wordsOfQuestion } from "../../ask/relevance.js";
import { codeNames, searchWords } from "../../ask/words.js";
import { loadGraphCached } from "../../context/graph-store.js";
import { formatLearningHints, queryMatchingLearnings } from "../../storage/learnings.js";
import { contextDirFor } from "../../util/paths.js";
import { invalidateSpanIfModified, recordShownSource, stampSeenMtime } from "../../util/spans.js";
import { exploreRepos } from "../../workspace/workspace.js";
import { buildUniqueRepoLabels } from "../agy/workspace-paths.js";
import { collectCoupledArtifacts, formatCoupledFooter } from "../engine/drift-links.js";
import { forbidsRepoReads, isAppMessage, isHostSlashCommand, questionOf } from "./limits.js";

const HEADER_WITH_SOURCE = "[plexer] Current source; treat it as read.",
    HEADER_PLACES_ONLY =
        "[plexer] Candidate places only (no source shown). Run `plexer explore` or `plexer batch` to read source.";
const MAX_LEARNINGS = 2,
    MAX_LINKED = 6;
const SINGLE_FILE_BUDGET_BYTES = 1650,
    BROAD_BUDGET_BYTES = 3200;
const UNGROUNDED_SCORE_FLOOR = 15;
const CODE_FILE_PATH_RE =
    /(?:^|[\s`'"(\[])((?:[\w@.+-]+\/)+[\w@.+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|java|rb|cs|cpp|c|h|hpp|swift|kt|php)|[\w@+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|java|rb|cs|cpp|hpp|swift|kt|php))(?!\s*\()(?=$|[\s`'")\].,:;?!])/gi;
const MULTI_SCOPE_RE =
    /\b(?:callers?|all\s+uses|across|everywhere|migrate|refactor|rename|move|propagate|throughout|both|multiple|several)\b/i;
const PLACE_LIST_HEADING_RE = /^(Further places, best first:|Places, best first:)$/m;
const SYMBOL_LINE_RE =
    /^(\s+\d+-\d+\s+)([A-Za-z_$][\w$]*(?:(?:\.#?|\.|::|#)[A-Za-z_$][\w$]*)*)(?=$|[\s(<:=,\[]|…)(.*)$/;
const RETURN_TYPE_RE = /\s*->\s*([A-Za-z_$][\w$:<>[\]?&|]{1,28})$/;
const TRIVIAL_RETURN_RE =
    /^(?:void|none|bool|boolean|int|uint|usize|isize|float|str|string|number|any|unknown|never|error|err)$/i;
const BARE_COMMENT_LINE_RE = /^\s*\d+\s+(?:\/\/|#|\/\*|--|\*)/;
const TYPO_NOTE_RE = /^Not in this code as written, so read as typos:/m;

/** Focused single-file prompts already name their target and need only a compact snippet, not a 4 KB repo dump. */
function classifyPromptScope(question) {
    const files = new Set();
    const withoutFiles = question.replace(CODE_FILE_PATH_RE, (_full, filePath) => {
        files.add(filePath.replace(/^\.\//, ""));
        return " ";
    });
    const names = [...codeNames(withoutFiles)].filter((n) => n.length > 1);
    if (!MULTI_SCOPE_RE.test(question) && files.size === 1 && names.length <= 2) return "single-file";
    return "broad";
}

function parsePlaceGroups(places) {
    const match = PLACE_LIST_HEADING_RE.exec(places);
    if (!match) return null;
    const heading = match[1];
    const before = places.slice(0, match.index).trimEnd();
    const rest = places.slice(match.index + match[0].length).replace(/^\n/, "");
    const splitAt = rest.search(/\n\n(?=Also matches in:)/);
    const listText = splitAt >= 0 ? rest.slice(0, splitAt) : rest;
    const after = splitAt >= 0 ? rest.slice(splitAt + 2).trim() : "";
    const groups = [];
    let cur = null;
    for (const line of listText.split("\n")) {
        if (!line.trim()) continue;
        if (/^\S/.test(line)) {
            cur = { path: line.trim(), lines: [] };
            groups.push(cur);
        } else if (cur) {
            cur.lines.push(line);
        }
    }
    return { heading, before, after, groups };
}

const sharesStem = (a, b) => a === b || (a.length >= 5 && b.length >= 5 && (a.startsWith(b) || b.startsWith(a)));

/** Reject unsolicited prose-only hints whose matches are typo-guessed comments or ungrounded low-score hits. */
function isWeakUnsolicitedHint(question, places, score, repoDir = null, hintMeta = null) {
    if (places.includes("```")) return false;
    const parsed = parsePlaceGroups(places);
    const top = parsed?.groups[0];
    if (!top) return false;
    if (TYPO_NOTE_RE.test(places) && top.lines[0] && BARE_COMMENT_LINE_RE.test(top.lines[0])) return true;
    const { telling } = wordsOfQuestion(question, { repoWords: repoNameWords(repoDir) });
    if (TYPO_NOTE_RE.test(places)) {
        for (const [, fixed] of places.matchAll(/\bas "([^"]+)"/g)) {
            for (const word of searchWords(fixed)) telling.add(word);
        }
    }
    const scoreFloor = hintMeta?.size
        ? Math.max(12.5, 1.85 * Math.log(Math.max(2, hintMeta.size)))
        : UNGROUNDED_SCORE_FLOOR;
    if (telling.size >= 4 && score < scoreFloor) {
        const hitsIn = (group) => {
            const words = [...new Set(searchWords(`${group.path} ${group.lines.slice(0, 6).join(" ")}`))];
            return [...telling].filter((word) => words.some((candidate) => sharesStem(word, candidate))).length;
        };
        const firstHits = hitsIn(top);
        const maxTop5 = Math.max(...parsed.groups.slice(0, 5).map(hitsIn));
        if (firstHits === 0 && maxTop5 <= 1) return true;
        if (telling.size >= 5 && maxTop5 <= 1 && hintMeta?.top1Weak) return true;
    }
    return false;
}

function compactSymbolLine(line) {
    const sm = SYMBOL_LINE_RE.exec(line);
    if (!sm) return line;
    const [, prefix, symbol, tail] = sm;
    const ret = tail ? RETURN_TYPE_RE.exec(tail.trimEnd()) : null;
    if (ret && !TRIVIAL_RETURN_RE.test(ret[1])) return `${prefix}${symbol} -> ${ret[1]}`;
    return `${prefix}${symbol}`;
}

/** Builds a concrete 1-command next step for places-only Turn-0 hints using top candidate files/symbols. */
function placesOnlyNextStep(places) {
    const parsed = parsePlaceGroups(places);
    const first = parsed?.groups[0];
    if (!first?.path) return "";
    const symOf = (group) => {
        const sm = SYMBOL_LINE_RE.exec(group.lines[0] ?? "");
        const bare = sm?.[2]?.split(/[.#]|::/).pop() ?? "";
        return /^[A-Za-z_$][\w$]*$/.test(bare) ? bare : "";
    };
    const s0 = symOf(first);
    const op0 = s0 ? `read ${first.path} --fold --focus ${s0}` : `read ${first.path} --skeleton`;
    const second = parsed.groups[1];
    const op1 = second?.path ? ` "read ${second.path} --skeleton"` : "";
    return `Next: \`plexer batch "${op0}"${op1}\` or \`plexer explore "<question>"\`.`;
}

/** Compact place-list lines to `span  SymbolName` (plus non-trivial return type), keeping navigation spans intact. */
function compactPlaceList(places, { maxFiles = Infinity, maxSymsPerFile = Infinity, maxBytes = Infinity } = {}) {
    const parsed = parsePlaceGroups(places);
    if (!parsed?.groups.length) return places;
    const kept = [];
    let used = 0;
    for (const group of parsed.groups) {
        if (kept.length >= maxFiles) break;
        const compactLines = group.lines.slice(0, maxSymsPerFile).map(compactSymbolLine);
        const chunk = [group.path, ...compactLines].join("\n");
        const bytes = Buffer.byteLength(chunk, "utf8") + 1;
        if (kept.length > 0 && used + bytes > maxBytes) break;
        kept.push(chunk);
        used += bytes;
    }
    const body = kept.length ? `${parsed.heading}\n${kept.join("\n")}` : "";
    return [parsed.before, body, parsed.after].filter(Boolean).join("\n\n");
}

/** Notes that people saved about these symbols. */
function learningsAbout(outDir, symbols, limit = MAX_LEARNINGS) {
    if (!symbols.length) return "";
    return formatLearningHints(
        queryMatchingLearnings(outDir, {
            files: symbols.map(({ file }) => file),
            symbols: symbols.map(({ name }) => name),
            limit,
        }),
    );
}

/** Workflows, specs, settings and docs that depend on these symbols. An edit can break them. */
function linkedFiles(outDir, symbols, prompt, maxItems = MAX_LINKED) {
    if (!symbols.length) return "";
    const graph = loadGraphCached(outDir),
        ids = graph.nodes
            .filter((node) => symbols.some(({ file, span }) => node.path === file && node.span === span))
            .map(({ id }) => id);
    return formatCoupledFooter(
        collectCoupledArtifacts(
            graph,
            symbols.map(({ file }) => file),
            ids,
            { contextText: prompt, maxItems },
        ),
    );
}

/**
 * @param {object} state The session. It learns which source the agent has now seen.
 * @param {string[]} dirs Repositories with an index that matches the files.
 * @returns {string | null} Null when nothing in the code clearly matches, or when the agent has already seen the
 * answer.
 */
export function promptHint(state, dirs, prompt) {
    if (!dirs.length || isAppMessage(prompt) || isHostSlashCommand(prompt) || forbidsRepoReads(prompt)) return null;
    const labels = dirs.length > 1 ? buildUniqueRepoLabels(dirs) : [""];
    const question = questionOf(prompt);
    if (!question) return null;
    const scope = classifyPromptScope(question);
    const {
        ok,
        repo,
        text: answer,
        symbols,
        score,
        hintMeta,
    } = exploreRepos(
        dirs.map((dir, index) => ({ dir, label: labels[index] })),
        question,
        { isHint: true, budgetBytes: scope === "single-file" ? SINGLE_FILE_BUDGET_BYTES : BROAD_BUDGET_BYTES },
    );
    if (!ok) return null;
    const dir = dirs[labels.indexOf(repo)];
    const rawPlaces = answer.replace(/^# explore: .*\n+/m, "").trim();
    if (isWeakUnsolicitedHint(question, rawPlaces, score, dir, hintMeta)) return null;
    const hasFence = rawPlaces.includes("```");
    const places = compactPlaceList(
        rawPlaces,
        hasFence && scope === "single-file" ? { maxFiles: 3, maxSymsPerFile: 3, maxBytes: 350 } : {},
    );
    const record = (seenSpans) => recordShownSource(seenSpans, places, repo ? `${repo}/` : ""),
        sourceFiles = record({});
    for (const file of sourceFiles) invalidateSpanIfModified(state, file, dirs);
    const seenSpans = structuredClone(state.seenSpans ?? {});
    record(seenSpans);
    const key = createHash("sha256").update(places).digest("hex").slice(0, 16);
    if (state.lastHint === key || (sourceFiles.length && isDeepStrictEqual(seenSpans, state.seenSpans))) return null;
    Object.assign(state, { lastHint: key, seenSpans, turn0Matched: true, turn0SeenKeys: sourceFiles });
    for (const file of sourceFiles) stampSeenMtime(state, file, dirs);
    const outDir = contextDirFor(dir),
        names = codeNames(prompt),
        named = symbols.filter(({ name }) => names.has(name.split(/\W/).pop())),
        activeSymbols = named.length ? named : symbols.slice(0, scope === "single-file" ? 1 : 2);
    const header = sourceFiles.length ? HEADER_WITH_SOURCE : HEADER_PLACES_ONLY;
    const nextStep = sourceFiles.length ? "" : placesOnlyNextStep(places);
    return [
        header,
        places,
        nextStep,
        linkedFiles(outDir, activeSymbols, prompt, scope === "single-file" ? 3 : named.length ? MAX_LINKED : 3),
        learningsAbout(outDir, activeSymbols, scope === "single-file" ? 1 : MAX_LEARNINGS),
    ]
        .filter(Boolean)
        .join("\n");
}
