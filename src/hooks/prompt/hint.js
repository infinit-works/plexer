/** Tells the agent where to look for what the user asks, when the index clearly has it. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { codeNames } from "../../ask/words.js";
import { loadGraphCached } from "../../context/graph-store.js";
import { formatLearningHints, queryMatchingLearnings } from "../../storage/learnings.js";
import { contextDirFor } from "../../util/paths.js";
import { invalidateSpanIfModified, recordShownSource, stampSeenMtime } from "../../util/spans.js";
import { exploreRepos } from "../../workspace/workspace.js";
import { buildUniqueRepoLabels } from "../agy/workspace-paths.js";
import { collectCoupledArtifacts, formatCoupledFooter } from "../engine/drift-links.js";
import { forbidsRepoReads, isAppMessage, questionOf } from "./limits.js";

const HEADER = "[plexer] `plexer explore` ran on this request.",
    AS_READ = " The source below is current, so treat it as read.";
const MAX_LEARNINGS = 2,
    MAX_LINKED = 6;

/** Notes that people saved about these symbols. */
function learningsAbout(outDir, symbols) {
    if (!symbols.length) return "";
    return formatLearningHints(
        queryMatchingLearnings(outDir, {
            files: symbols.map(({ file }) => file),
            symbols: symbols.map(({ name }) => name),
            limit: MAX_LEARNINGS,
        }),
    );
}

/** Workflows, specs, settings and docs that depend on these symbols. An edit can break them. */
function linkedFiles(outDir, symbols, prompt) {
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
            { contextText: prompt, maxItems: MAX_LINKED },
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
    if (!dirs.length || isAppMessage(prompt) || forbidsRepoReads(prompt)) return null;
    const labels = dirs.length > 1 ? buildUniqueRepoLabels(dirs) : [""];
    const {
        ok,
        repo,
        text: answer,
        symbols,
    } = exploreRepos(
        dirs.map((dir, index) => ({ dir, label: labels[index] })),
        questionOf(prompt),
        { isHint: true },
    );
    if (!ok) return null;
    const dir = dirs[labels.indexOf(repo)],
        places = answer.replace(/^# explore: .*\n+/m, "").trim();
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
        named = symbols.filter(({ name }) => names.has(name.split(/\W/).pop()));
    return [
        `${HEADER}${sourceFiles.length ? AS_READ : ""}`,
        places,
        linkedFiles(outDir, named, prompt),
        learningsAbout(outDir, named.length ? named : symbols),
    ]
        .filter(Boolean)
        .join("\n");
}
