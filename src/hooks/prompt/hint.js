/** Tells the agent where to look for what the user asks, when the index clearly has it. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { repoNameWords, wordsOfQuestion } from "../../ask/relevance.js";
import { codeNames, searchWords } from "../../ask/words.js";
import { loadGraphCached } from "../../context/graph-store.js";
import { formatLearningHints, queryMatchingLearnings } from "../../storage/learnings.js";
import { contextDirFor, isTestPath } from "../../util/paths.js";
import { invalidateSpanIfModified, recordShownSource, stampSeenMtime } from "../../util/spans.js";
import { truncateFenceSafeBytes } from "../../util/truncate.js";
import { exploreRepos } from "../../workspace/workspace.js";
import { buildUniqueRepoLabels } from "../agy/workspace-paths.js";
import { collectCoupledArtifacts, formatCoupledFooter } from "../engine/drift-links.js";
import { forbidsRepoReads, isAppMessage, isHostSlashCommand, questionOf } from "./limits.js";

const HEADER_WITH_SOURCE = "[plexer] Current source; treat it as read.",
    HEADER_PLACES_ONLY =
        "[plexer] Candidate places only (no source shown). Run `plexer explore` or `plexer batch` to read source.";
const MAX_LEARNINGS = 2,
    MAX_LINKED = 3;
const SINGLE_FILE_BUDGET_BYTES = 1650,
    BROAD_BUDGET_BYTES = 3200;
const UNGROUNDED_SCORE_FLOOR = 15;
const CODE_FILE_PATH_RE =
    /(?:^|[\s`'"(\[])((?:[\w@.+-]+\/)+[\w@.+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|java|rb|cs|cpp|c|h|hpp|swift|kt|php)|[\w@+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|java|rb|cs|cpp|hpp|swift|kt|php))(?!\s*\()(?=$|[\s`'")\].,:;?!])/gi;
const MULTI_SCOPE_RE =
    /\b(?:callers?|all\s+uses|across|everywhere|migrate|refactor|rename|move|propagate|throughout|both|multiple|several)\b/i;
const PLACE_LIST_HEADING_RE = /^(Further places, best first:|Places, best first:)$/m;
const FURTHER_HEADING_RE = /^Further places, best first:$/m;
const TOP_PLACES_HEADING_RE = /^(Top places:)$/m;
const EXCERPT_BLOCK_RE = /^([^\s:]+):L\d+-L\d+ {2}([^\s]+).* {2}\(excerpt\)$/m;
const MAX_SOURCE_NEXT_BYTES = 96;
const INLINE_GROUP_RE = /^(\S+) {2}(\d+-\d+\s+.+)$/;
const INLINE_ITEM_RE = /^(\d+-\d+\s+)([A-Za-z_$][\w$]*(?:(?:\.#?|\.|::|#)[A-Za-z_$][\w$]*)*)(?=$|[\s(<:=,\[]|…)(.*)$/;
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

function parsePlaceGroups(places, headingRe = PLACE_LIST_HEADING_RE) {
    const match = headingRe.exec(places);
    if (!match) return null;
    const heading = match[1];
    const before = places.slice(0, match.index).trimEnd();
    const rest = places.slice(match.index + match[0].length).replace(/^\n/, "");
    const splitAt = rest.search(/\n\n/);
    const listText = splitAt >= 0 ? rest.slice(0, splitAt) : rest;
    const after = splitAt >= 0 ? rest.slice(splitAt + 2).trim() : "";
    const groups = [];
    let cur = null;
    for (const line of listText.split("\n")) {
        if (!line.trim()) continue;
        if (/^\S/.test(line)) {
            const inlineMatch = INLINE_GROUP_RE.exec(line);
            if (inlineMatch) {
                const inlineItems = inlineMatch[2]
                    .split(/,\s+(?=(?:\d+-\d+\s+)?[A-Za-z_$#])/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                cur = { path: inlineMatch[1], inlineItems, lines: [] };
            } else {
                cur = { path: line.trim(), inlineItems: [], lines: [] };
            }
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
            const body = [...(group.inlineItems ?? []), ...group.lines.slice(0, 6)].join(" ");
            const words = [...new Set(searchWords(`${group.path} ${body}`))];
            return [...telling].filter((word) => words.some((candidate) => sharesStem(word, candidate))).length;
        };
        if (hintMeta?.candidateFallback) {
            const combined = parsed.groups
                .slice(0, 3)
                .map((g) => `${g.path} ${[...(g.inlineItems ?? []), ...g.lines.slice(0, 4)].join(" ")}`)
                .join(" ");
            const unionWords = [...new Set(searchWords(combined))];
            const unionHits = [...telling].filter((word) =>
                unionWords.some((candidate) => sharesStem(word, candidate)),
            ).length;
            if (unionHits < 2) return true;
        } else {
            const firstHits = hitsIn(top);
            const maxTop5 = Math.max(...parsed.groups.slice(0, 5).map(hitsIn));
            if (firstHits === 0 && maxTop5 <= 1) return true;
            if (telling.size >= 5 && maxTop5 <= 1 && hintMeta?.top1Weak) return true;
        }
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

function compactInlineItem(item) {
    const im = INLINE_ITEM_RE.exec(item);
    if (!im) return item;
    const [, prefix, symbol, tail] = im;
    const ret = tail ? RETURN_TYPE_RE.exec(tail.trimEnd()) : null;
    if (ret && !TRIVIAL_RETURN_RE.test(ret[1])) return `${prefix}${symbol} -> ${ret[1]}`;
    return `${prefix}${symbol}`;
}

const symOfGroup = (group) => {
    if (group?.inlineItems?.length) {
        const im = INLINE_ITEM_RE.exec(group.inlineItems[0]);
        const bare = im?.[2]?.split(/[.#]|::/).pop() ?? "";
        if (/^[A-Za-z_$][\w$]*$/.test(bare)) return bare;
    }
    const sm = SYMBOL_LINE_RE.exec(group?.lines?.[0] ?? "");
    const bare = sm?.[2]?.split(/[.#]|::/).pop() ?? "";
    return /^[A-Za-z_$][\w$]*$/.test(bare) ? bare : "";
};

/** Builds a concrete 1-line next step for places-only or excerpt/unshown-places source Turn-0 hints. */
function buildNextStep(places, { hasSource = false, shownFiles = [] } = {}) {
    if (!hasSource) {
        const parsed = parsePlaceGroups(places);
        const first = parsed?.groups[0];
        if (!first?.path) return "";
        const s0 = symOfGroup(first);
        const op0 = s0 ? `read ${first.path} --fold --focus ${s0}` : `read ${first.path} --skeleton`;
        const second = parsed.groups[1];
        const op1 = second?.path ? ` "read ${second.path} --skeleton"` : "";
        return `Next: \`plexer batch "${op0}"${op1}\` or \`plexer explore "<question>"\`.`;
    }
    const shownSet = new Set(shownFiles.map((f) => String(f).replace(/^\.\//, "")));
    const hasExcerpt = places.includes("  (excerpt)");
    const candidates = [];
    const seenPaths = new Set();
    for (const headingRe of [TOP_PLACES_HEADING_RE, PLACE_LIST_HEADING_RE]) {
        const parsed = parsePlaceGroups(places, headingRe);
        for (const group of parsed?.groups ?? []) {
            const norm = group.path.replace(/^\.\//, "");
            if (seenPaths.has(norm) || shownSet.has(norm)) continue;
            seenPaths.add(norm);
            candidates.push(group);
        }
    }
    const prodCandidates = candidates.filter((g) => !isTestPath(g.path));
    const orderedCandidates = prodCandidates.length
        ? [...prodCandidates, ...candidates.filter((g) => isTestPath(g.path))]
        : candidates;
    if (orderedCandidates.length > 0) {
        const first = orderedCandidates[0];
        const s0 = symOfGroup(first);
        const op0 = s0 ? `read ${first.path} --fold --focus ${s0}` : `read ${first.path} --skeleton`;
        const second = orderedCandidates[1];
        if (second?.path) {
            const twoOp = `Next: \`plexer batch "${op0}" "read ${second.path} --skeleton"\``;
            if (Buffer.byteLength(twoOp, "utf8") <= MAX_SOURCE_NEXT_BYTES) return twoOp;
        }
        const oneOp = `Next: \`plexer batch "${op0}"\``;
        if (Buffer.byteLength(oneOp, "utf8") <= MAX_SOURCE_NEXT_BYTES) return oneOp;
        const skelOp = `Next: \`plexer batch "read ${first.path} --skeleton"\``;
        if (Buffer.byteLength(skelOp, "utf8") <= MAX_SOURCE_NEXT_BYTES) return skelOp;
        return "";
    }
    if (hasExcerpt) {
        const m = EXCERPT_BLOCK_RE.exec(places);
        if (m) {
            const file = m[1];
            const bare = m[2].split(/[.#]|::/).pop() ?? "";
            const op0 =
                /^[A-Za-z_$][\w$]*$/.test(bare) && bare !== "top"
                    ? `read ${file} --fold --focus ${bare}`
                    : `read ${file} --skeleton`;
            const hint = `Next: \`plexer batch "${op0}"\``;
            if (Buffer.byteLength(hint, "utf8") <= MAX_SOURCE_NEXT_BYTES) return hint;
            const skelHint = `Next: \`plexer batch "read ${file} --skeleton"\``;
            if (Buffer.byteLength(skelHint, "utf8") <= MAX_SOURCE_NEXT_BYTES) return skelHint;
        }
    }
    return "";
}

function compactTopPlaces(places) {
    const parsed = parsePlaceGroups(places, TOP_PLACES_HEADING_RE);
    if (!parsed?.groups.length) return places;
    const kept = parsed.groups.map((group) => {
        const inlineOut = (group.inlineItems ?? []).map(compactInlineItem);
        const headLine = inlineOut.length ? `${group.path}  ${inlineOut.join(", ")}` : group.path;
        return [headLine, ...group.lines.map(compactSymbolLine)].join("\n");
    });
    const body = `${parsed.heading}\n${kept.join("\n")}`;
    return [parsed.before, body, parsed.after].filter(Boolean).join("\n\n");
}

function fitPlaceGroup(group, maxSymsPerFile, availBytes) {
    const pathBytes = Buffer.byteLength(group.path, "utf8") + 1;
    if (pathBytes > availBytes) return null;
    const inlineItems = group.inlineItems ?? [];
    if (inlineItems.length > 0) {
        const inlineOut = [];
        let groupBytes = pathBytes;
        for (const rawItem of inlineItems.slice(0, maxSymsPerFile)) {
            const compacted = compactInlineItem(rawItem);
            const delta = 2 + Buffer.byteLength(compacted, "utf8");
            if (groupBytes + delta > availBytes) break;
            inlineOut.push(compacted);
            groupBytes += delta;
        }
        const extraOut = [];
        const remSyms = Math.max(0, maxSymsPerFile - inlineOut.length);
        for (const rawLine of group.lines.slice(0, remSyms)) {
            const compacted = compactSymbolLine(rawLine);
            const lb = Buffer.byteLength(compacted, "utf8") + 1;
            if (groupBytes + lb > availBytes) break;
            extraOut.push(compacted);
            groupBytes += lb;
        }
        if (!inlineOut.length && !extraOut.length) return null;
        const headLine = inlineOut.length ? `${group.path}  ${inlineOut.join(", ")}` : group.path;
        return { text: [headLine, ...extraOut].join("\n"), bytes: groupBytes };
    }
    if (!group.lines.length) return { text: group.path, bytes: pathBytes };
    const linesOut = [group.path];
    let groupBytes = pathBytes;
    for (const rawLine of group.lines.slice(0, maxSymsPerFile)) {
        const compacted = compactSymbolLine(rawLine);
        const lb = Buffer.byteLength(compacted, "utf8") + 1;
        if (groupBytes + lb > availBytes) break;
        linesOut.push(compacted);
        groupBytes += lb;
    }
    if (linesOut.length === 1) return null;
    return { text: linesOut.join("\n"), bytes: groupBytes };
}

/** Compact place-list lines (multi-line or inline 1-line-per-file), fitting items strictly within `maxBytes`. */
function compactPlaceList(places, { maxFiles = Infinity, maxSymsPerFile = Infinity, maxBytes = Infinity } = {}) {
    const withCompactTop = compactTopPlaces(places);
    const parsed = parsePlaceGroups(withCompactTop);
    if (!parsed?.groups.length) return withCompactTop;
    const kept = [];
    let used = 0;
    for (const group of parsed.groups) {
        if (kept.length >= maxFiles) break;
        const fitted = fitPlaceGroup(group, maxSymsPerFile, maxBytes - used);
        if (!fitted) break;
        kept.push(fitted.text);
        used += fitted.bytes;
    }
    const body = kept.length ? `${parsed.heading}\n${kept.join("\n")}` : "";
    return [parsed.before, body, parsed.after].filter(Boolean).join("\n\n");
}

function removeSectionByHeading(text, headingRe) {
    const match = headingRe.exec(text);
    if (!match) return text;
    const before = text.slice(0, match.index).trimEnd();
    const rest = text.slice(match.index + match[0].length);
    const splitAt = rest.search(/\n\n/);
    const after = splitAt >= 0 ? rest.slice(splitAt + 2).trim() : "";
    return [before, after].filter(Boolean).join("\n\n");
}

/** Strictly caps final Turn-0 string to `maxBytes` UTF-8 bytes, prioritizing ranked code targets over manifest links. */
function assembleTurn0Bounded({ header, places, nextStep, coupled, learnings }, maxBytes = BROAD_BUDGET_BYTES) {
    const join = (p, n, c, l) => [header, p, n, c, l].filter(Boolean).join("\n");
    let curPlaces = places;
    let curNext = nextStep;
    let curCoupled = coupled;
    let curLearnings = learnings;
    let out = join(curPlaces, curNext, curCoupled, curLearnings);
    if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;

    const tryTrimFurther = () => {
        if (!FURTHER_HEADING_RE.test(curPlaces)) return false;
        const withoutFurther = removeSectionByHeading(curPlaces, FURTHER_HEADING_RE);
        const baseBytes = Buffer.byteLength(join(withoutFurther, curNext, curCoupled, curLearnings), "utf8");
        const overhead = (withoutFurther ? 2 : 0) + Buffer.byteLength("Further places, best first:\n", "utf8");
        const availForFurther = maxBytes - baseBytes - overhead;
        if (availForFurther < 24) return false;
        const trimmed = compactPlaceList(curPlaces, { maxFiles: 24, maxSymsPerFile: 6, maxBytes: availForFurther + 1 });
        const cand = join(trimmed, curNext, curCoupled, curLearnings);
        if (Buffer.byteLength(cand, "utf8") <= maxBytes) {
            curPlaces = trimmed;
            out = cand;
            return true;
        }
        return false;
    };

    // 1. Drop non-code coupled artifact links before clipping ranked code targets in Further places.
    if (curCoupled) {
        curCoupled = "";
        out = join(curPlaces, curNext, curCoupled, curLearnings);
        if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
    }
    // 2. Drop learnings before clipping Further places below a healthy floor (~180 B).
    if (curLearnings) {
        const withoutFurther = FURTHER_HEADING_RE.test(curPlaces)
            ? removeSectionByHeading(curPlaces, FURTHER_HEADING_RE)
            : curPlaces;
        const baseBytes = Buffer.byteLength(join(withoutFurther, curNext, curCoupled, curLearnings), "utf8");
        if (!FURTHER_HEADING_RE.test(curPlaces) || maxBytes - baseBytes < 210) {
            curLearnings = "";
            out = join(curPlaces, curNext, curCoupled, curLearnings);
            if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
        }
    }
    // 3. Trim Further places line/item-by-line to exact remaining budget (bounding group 0 cleanly).
    if (tryTrimFurther()) return out;
    // 4. Drop remaining learnings, then Siblings: (before Next:), then Next:, retrying Further places after each.
    if (curLearnings) {
        curLearnings = "";
        out = join(curPlaces, curNext, curCoupled, curLearnings);
        if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
        if (tryTrimFurther()) return out;
    }
    if (/^Siblings:/m.test(curPlaces)) {
        curPlaces = removeSectionByHeading(curPlaces, /^Siblings:/m);
        out = join(curPlaces, curNext, curCoupled, curLearnings);
        if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
        if (tryTrimFurther()) return out;
    }
    if (curNext) {
        curNext = "";
        out = join(curPlaces, curNext, curCoupled, curLearnings);
        if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
        if (tryTrimFurther()) return out;
    }
    if (FURTHER_HEADING_RE.test(curPlaces)) {
        curPlaces = removeSectionByHeading(curPlaces, FURTHER_HEADING_RE);
        out = join(curPlaces, curNext, curCoupled, curLearnings);
        if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
    }
    // 5. Final safety fallback for extreme headers/sections so <= 3200 B invariant is unbreakable (never drop Top places:).
    for (const headingRe of [/^Siblings:/m, /^Callers:$/m, /^Test contracts\b/m, /^Tests:/m, /^Types:$/m]) {
        if (!headingRe.test(curPlaces)) continue;
        curPlaces = removeSectionByHeading(curPlaces, headingRe);
        out = join(curPlaces, curNext, curCoupled, curLearnings);
        if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
    }
    return truncateFenceSafeBytes(out, maxBytes, { footer: "…" });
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
    const graph = loadGraphCached(outDir);
    const ids = [];
    for (const { file, span } of symbols) {
        for (const node of graph._nodesByPath?.get(file) ?? graph.nodes) {
            if (node.path === file && node.span === span) ids.push(node.id);
        }
    }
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
        hasFence
            ? scope === "single-file"
                ? { maxFiles: 3, maxSymsPerFile: 2, maxBytes: 240 }
                : { maxFiles: 24, maxSymsPerFile: 6, maxBytes: 1200 }
            : {},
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
    const shownRelFiles = repo
        ? sourceFiles.map((f) => (f.startsWith(`${repo}/`) ? f.slice(repo.length + 1) : f))
        : sourceFiles;
    const nextStep = buildNextStep(places, { hasSource: sourceFiles.length > 0, shownFiles: shownRelFiles });
    const coupled = linkedFiles(
        outDir,
        activeSymbols,
        prompt,
        scope === "single-file" ? 2 : named.length ? MAX_LINKED : 2,
    );
    const learnings = learningsAbout(outDir, activeSymbols, scope === "single-file" ? 1 : MAX_LEARNINGS);
    const turn0Cap = hintMeta?.candidateFallback ? 760 : BROAD_BUDGET_BYTES;
    return assembleTurn0Bounded({ header, places, nextStep, coupled, learnings }, turn0Cap);
}
