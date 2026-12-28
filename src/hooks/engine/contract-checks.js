import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { findBreaks, findBreaksOfGone } from "../../blast/breaks.js";
import { extractRemovedCliFlags, recheckRuntimeArtifactDrift } from "../../blast/linked/recheck.js";
import { findTextContractDrift } from "../../blast/linked/text-drift.js";
import { diffCodeContractSnapshots } from "../../graph/contract-facts.js";
import { tryFsCall, tryStatSync } from "../../util/fs.js";
import { contentHash } from "../../util/id.js";
import { readSourceFileUncached } from "../../util/read-cache.js";
import { cacheDir } from "../../util/state.js";
import { truncateUtf8Bytes } from "../../util/truncate.js";
import { promptDigest } from "../../util/session.js";

const KEEP_TEXT_MS = 24 * 60 * 60 * 1000,
    PRUNE_BEFORE_INTERVAL_MS = 60_000,
    MAX_CHECKS = 8;
const TEXT_DRIFT_CANDIDATE_RE = /[A-Z][A-Z0-9_]*_[A-Z0-9_]*|--[a-z][a-z0-9-]{2,}|\/\*|\*\/|"""|'''/;
const lastPruneByDir = new Map();
const VERIFIED_RELATIONS = new Set([
    "workflow_link",
    "manifest_link",
    "mount_link",
    "dynamic_load",
    "schema_link",
    "doc_link",
]);

/** Identifies one user request. Claude Code sends `prompt_id`; Codex sends `turn_id`. */
export function contractTask(state, input, host) {
    if (host === "agy")
        return input.conversationId
            ? `agy:${state.lastProcessedStep ?? -1}:${promptDigest(state.lastProcessedPrompt) ?? ""}`
            : null;
    const turn = input.turn_id ?? input.prompt_id;
    return turn && input.session_id ? `turn:${turn}` : null;
}

/** The text of a file from before an edit, kept beside the index because a session file holds no source. */
const textFile = (root, hash) => join(cacheDir(root), "before", hash);

function keepText(root, text) {
    const hash = contentHash(text),
        dir = join(cacheDir(root), "before"),
        dest = textFile(root, hash);
    if (!existsSync(dest)) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(dest, text);
    }
    const now = Date.now();
    if (now - (lastPruneByDir.get(dir) ?? 0) >= PRUNE_BEFORE_INTERVAL_MS) {
        lastPruneByDir.set(dir, now);
        tryFsCall(null, () => {
            for (const name of readdirSync(dir)) {
                if (now - (tryStatSync(join(dir, name))?.mtimeMs ?? 0) > KEEP_TEXT_MS)
                    rmSync(join(dir, name), { force: true });
            }
        });
    }
    return hash;
}

/**
 * The text before an edit. After an edit that left an error in the syntax, that is the last text without one, since
 * only then the edit is done.
 */
export function wholeTextBefore(state, root, file, beforeText) {
    const hash = state?.unfinishedEdits?.[`${root}::${file}`];
    return (hash && tryFsCall(null, () => readSourceFileUncached(textFile(root, hash)))) || beforeText;
}

/** Keeps that text as long as the file has an error. */
export function rememberUnfinished(state, root, file, beforeText, isUnfinished) {
    const { [`${root}::${file}`]: known, ...others } = state.unfinishedEdits ?? {};
    if (isUnfinished)
        state.unfinishedEdits = Object.fromEntries(
            [...Object.entries(others), [`${root}::${file}`, known ?? keepText(root, beforeText)]].slice(-MAX_CHECKS),
        );
    else if (known) state.unfinishedEdits = others;
}

/**
 * Remembers for the end of the turn that an edit broke uses. They were written for the text before the first such edit.
 */
export function rememberBreaks(state, root, file, beforeText, breaks, task) {
    const pending = state.pendingContractChecks ?? [],
        same = (check) => check.root === root && check.file === file;
    const earlier = pending.find((check) => same(check) && check.task === task),
        union = (key, found) => [...new Set([...(earlier?.[key] ?? []), ...found])];
    state.pendingContractChecks = [
        ...pending.filter((check) => !same(check)),
        {
            root,
            file,
            task,
            before: earlier?.before ?? keepText(root, beforeText),
            symbols: union(
                "symbols",
                breaks.map(({ symbol }) => symbol),
            ),
            users: union(
                "users",
                breaks.flatMap(({ callers }) => callers.map((caller) => caller.file)),
            ),
        },
    ].slice(-MAX_CHECKS);
}

/** What the edits of a file still break, or null when that can't be known. */
function recheckBreaks({ root, file, before, users }, edited) {
    const [beforeText, afterText] = [textFile(root, before), join(root, file)].map((path) =>
        tryFsCall(null, () => readSourceFileUncached(path)),
    );
    const options = { edited, users: [...users, ...edited] };
    if (beforeText !== null && !existsSync(join(root, file))) return findBreaksOfGone(root, file, beforeText, options);
    return beforeText === null || afterText === null ? null : findBreaks(root, file, beforeText, afterText, options);
}

/** The lines in which two texts differ, with one more around them. */
function changedLines(beforeText, afterText) {
    const [before, after] = [beforeText, afterText].map((text) => text.split("\n")),
        shorter = Math.min(before.length, after.length);
    let start = 0,
        end = 0;
    while (start < shorter && before[start] === after[start]) start++;
    while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end++;
    return [before, after].flatMap((lines) => lines.slice(Math.max(0, start - 1), lines.length - end + 1)).join("\n");
}

/**
 * How the flags, env vars, routes, and columns a file defines differ after an edit. Null when they do not. All of them
 * are strings, except for env vars.
 */
export function contractDelta(root, file, beforeText, afterText, mountPrefixes = []) {
    if (!/["'`]|env|required/i.test(changedLines(beforeText, afterText))) return null;
    return diffCodeContractSnapshots(beforeText, afterText, file, {
        rootDir: root,
        skipBeforeDiskDeps: true,
        mountPrefixes,
    });
}

const countWildcardPaths = (text) => text.match(/["'`]\/[^"'`\s]*\*/g)?.length ?? 0;

/** The part in which two names differ, for a name that code puts together from pieces. */
function differingParts(a, b) {
    let start = 0,
        end = 0;
    while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
    while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
    return [a.slice(start, a.length - end), b.slice(start, b.length - end)];
}

/**
 * Before the key, code that reads an env var: `process.env.KEY`, `os.environ["KEY"]`, `getenv("KEY")`,
 * `env::var("KEY")`.
 */
const ENV_READ_RE =
    /(\b(?:env|environ|getenv|Getenv|LookupEnv)(?:::var(?:_os)?|!)?(?:\??\.get)?(?:\??\.|(?:\?\.)?\[\s*["'`]|\(\s*["'`]))([A-Z][A-Z0-9_]{3,})\b/g;
const shortHash = (text) => createHash("sha256").update(text).digest("base64url").slice(0, 10);

/**
 * The lines that read env vars, as their keys, the rest of the line, and the line before. Hashed, because a session
 * file holds no source.
 */
function envLines(text) {
    const found = [];
    let before = "";
    for (const line of text.split("\n")) {
        const keys = [...line.matchAll(ENV_READ_RE)].map((m) => m[2]);
        if (keys.length)
            found.push({
                keys,
                line: shortHash(line),
                rest: shortHash(line.replace(ENV_READ_RE, "$1")),
                before: shortHash(before),
                falls: /\?\?|\|\||\bor\b/.test(line),
            });
        if (line.trim()) before = line;
    }
    return found;
}

/** Env-reading lines from before the first edit of this task, because a rename can take several edits. */
function firstEnvLines(state, task, id, beforeText) {
    if (!state || !task) return envLines(beforeText);
    if (state.envLinesBefore?.task !== task) state.envLinesBefore = { task, files: {} };
    return (state.envLinesBefore.files[id] ??= envLines(beforeText));
}

/**
 * Renamed env keys: a line in the same place that changed in nothing but the key. Any other new key may be unrelated.
 */
function renamedEnvKeys(linesBefore, afterText) {
    if (!linesBefore.length) return [];
    const linesAfter = envLines(afterText),
        without = (lines, others) => {
            const known = new Set(others.map(({ line }) => line));
            return lines.filter(({ line }) => !known.has(line));
        };
    const gone = without(linesBefore, linesAfter),
        fresh = without(linesAfter, linesBefore);
    const goneLines = new Set(gone.map(({ line }) => line)),
        freshLines = new Set(fresh.map(({ line }) => line)),
        pairs = [];
    for (const old of gone) {
        const at = fresh.findIndex(
            (line) =>
                line.rest === old.rest &&
                (line.before === old.before || (freshLines.has(line.before) && goneLines.has(old.before))),
        );
        if (at < 0) continue;
        const [line] = fresh.splice(at, 1);
        // The other keys of a fallback still work.
        if (old.falls && old.keys.some((key) => line.keys.includes(key))) continue;
        pairs.push(...old.keys.map((key, i) => [key, line.keys[i]]).filter(([key, newKey]) => key !== newKey));
    }
    return pairs;
}

/** Renamed env keys that code puts together from pieces: a line changed in nothing but the piece. */
function renamedEnvPieces({ removedEnvKeys, addedEnvKeys }, beforeText, afterText) {
    if (!removedEnvKeys.length || !addedEnvKeys.length) return [];
    const afterLines = new Set(afterText.split("\n")),
        goneLines = beforeText.split("\n").filter((line) => !afterLines.has(line));
    const becomes = ([a, b]) => goneLines.some((line) => line.includes(a) && afterLines.has(line.replaceAll(a, b)));
    const readWhole = new Set([...beforeText.matchAll(ENV_READ_RE)].map((m) => m[2]));
    return removedEnvKeys
        .filter((key) => !readWhole.has(key))
        .flatMap((key) => addedEnvKeys.map((newKey) => [key, newKey]))
        .filter((pair) => becomes(pair) || becomes(differingParts(...pair)));
}

/**
 * The names of functions, classes and values at the top of a file that an edit removed. A command can start one of
 * them.
 */
function removedNames(beforeText, afterText) {
    const names = [
        ...beforeText.matchAll(
            /^(?:export\s+)?(?:(?:async\s+)?(?:def|function)\s+|class\s+|const\s+|exports\.)?([A-Za-z_]\w*)\s*[(:={]/gm,
        ),
    ].map((m) => m[1]);
    return [...new Set(names)].filter((name) => !new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(afterText));
}

/**
 * What the edit removed or newly requires, in the form the rechecker takes. Null when nothing others rely on changed.
 */
function contractChange({ beforeText, afterText }, delta, linesBefore) {
    const addsWildcard = countWildcardPaths(afterText) > countWildcardPaths(beforeText);
    const change = {
        tokens: [...extractRemovedCliFlags(beforeText, afterText), ...removedNames(beforeText, afterText)].slice(0, 12),
        renamedEnvKeys: [
            ...new Set(
                [
                    ...renamedEnvKeys(linesBefore, afterText),
                    ...(delta ? renamedEnvPieces(delta, beforeText, afterText) : []),
                ].map((pair) => pair.join(" ")),
            ),
        ],
        requiredAdditions: [
            ...new Set([...(delta?.addedRequiredCliFlags ?? []), ...(delta?.addedRequiredFields ?? [])]),
        ].slice(0, 8),
        requiredSchemaCols: delta?.addedSchemaCols ?? [],
        // A wildcard that comes in with the edit may serve the routes it removed.
        removedRoutes: addsWildcard ? [] : (delta?.removedHttpPaths ?? []),
        removedMethods: addsWildcard ? [] : (delta?.removedHttpMethods ?? []),
    };
    return Object.values(change).some((list) => list.length) ? change : null;
}

/** Adds a later edit's changes. */
function mergeChange(earlier, later) {
    if (!earlier) return later;
    const merged = {};
    for (const key of Object.keys(later)) {
        merged[key] = [...new Set([...later[key], ...(earlier[key] ?? [])])].slice(0, 12);
    }
    return merged;
}

export const editedInPrompt = (state, root) =>
    (state?.editedFilesInPrompt ?? [])
        .filter((entry) => entry.startsWith(`${root}::`))
        .map((entry) => entry.slice(root.length + 2));

/** Text of a file from before the first edit of this task, so multi-hunk edits see cumulative removals cleanly. */
function firstFileText(state, task, root, file, beforeText) {
    if (!state || !task) return beforeText;
    const id = `${root}::${file}`;
    if (state.textBeforeByFile?.task !== task) state.textBeforeByFile = { task, files: {} };
    const existing = state.textBeforeByFile.files[id];
    if (!existing) {
        state.textBeforeByFile.files[id] = keepText(root, beforeText);
        return beforeText;
    }
    return tryFsCall(null, () => readSourceFileUncached(textFile(root, existing))) ?? beforeText;
}

/**
 * Checks every linked file against the edit and returns the stale references found on disk.
 * Findings other than docs are kept for the end of the turn. A stale doc is not worth another model turn.
 */
export function findStaleLinks(
    state,
    root,
    { file, beforeText, afterText, links, mountPrefixes = [], task = null, delta },
) {
    if (!root || !file || !beforeText || !afterText) return [];
    const targets = (links ?? []).filter((link) => VERIFIED_RELATIONS.has(link.relation) && link.path);
    const findings = [],
        editedFiles = editedInPrompt(state, root);
    if (targets.length) {
        if (delta === undefined) delta = contractDelta(root, file, beforeText, afterText, mountPrefixes);
        const change = contractChange(
            { beforeText, afterText },
            delta,
            firstEnvLines(state, task, `${root}::${file}`, beforeText),
        );
        if (change) {
            let pending = state?.pendingDriftChecks ?? [];
            for (const { path: artifactPath, relation, via } of targets) {
                const check = { root, file, artifactPath, relation, via, mountPrefixes };
                const refs = recheckRuntimeArtifactDrift(root, { ...check, ...change, editedFiles });
                for (const ref of refs ?? []) findings.push({ file, relation, ...ref, path: ref.path ?? artifactPath });
                if (!state || !task || relation === "doc_link" || refs?.length === 0) continue;
                const same = (c) => c.root === root && c.file === file && c.artifactPath === artifactPath;
                const earlier = pending.find(same)?.change;
                pending = [
                    ...pending.filter((c) => !same(c)),
                    { ...check, change: mergeChange(earlier, change), task },
                ];
            }
            if (state && task && pending.length) state.pendingDriftChecks = pending.slice(-16);
        }
    }
    const baseBefore = firstFileText(state, task, root, file, beforeText);
    if (basename(file) === "package.json" || TEXT_DRIFT_CANDIDATE_RE.test(changedLines(baseBefore, afterText))) {
        const textDrift = findTextContractDrift(root, { file, beforeText: baseBefore, afterText, links, editedFiles });
        for (const ref of textDrift) findings.push({ file, ...ref });
    }
    return findings;
}

const describeStale = ({ path, line, text }) => `${path}${line ? `:L${line}` : ""} ${text}`;

/** Keeps whole lines within the limit and says how many did not fit. */
function fitLines(lines, maxBytes, prefix = "") {
    const kept = [];
    let used = 0;
    for (const line of lines) {
        const text = prefix + truncateUtf8Bytes(line, maxBytes - 40);
        const bytes = Buffer.byteLength(text, "utf8") + 1;
        if (kept.length && used + bytes > maxBytes - 24) break;
        kept.push(text);
        used += bytes;
    }
    if (kept.length < lines.length) kept.push(`${prefix}${lines.length - kept.length} more`);
    return kept.join("\n");
}

/** One line per stale reference. */
export const formatStaleFindings = (findings, { maxBytes = 420 } = {}) =>
    fitLines([...new Set(findings.map(describeStale))], maxBytes, "⚠ stale: ") || null;

/** The edits that the end of the turn looks at again, as `{ root, file }`. */
export const pendingEdits = (state) => state?.pendingContractChecks ?? [];

export function hasPendingContractOrDriftChecks(state) {
    return Boolean(state?.pendingContractChecks?.length || state?.pendingDriftChecks?.length);
}

function closeTask(state, task) {
    const closed = new Set(state.closedContractTasks ?? []);
    if (state.closedContractTask) closed.add(state.closedContractTask);
    closed.add(task);
    // Pin unresolved tasks even if delayed stops arrive after many newer turns.
    const pinned = [
        ...(state.pendingContractChecks ?? []).map((c) => c.task),
        ...(state.pendingDriftChecks ?? []).map((c) => c.task),
    ].filter((id) => closed.has(id));
    state.closedContractTasks = [...new Set([...closed].slice(-8).concat(pinned))];
    delete state.closedContractTask;
}

/** Revalidates callers and runtime drift links; spends at most one continuation per task across all findings. */
export function verifyContractChecks(state, roots, input, host) {
    if (!hasPendingContractOrDriftChecks(state)) return null;
    const task = contractTask(state, input, host);
    if (!task) return null;
    if (host === "agy" && (input.error || input.terminationReason !== "NO_TOOL_CALL")) {
        closeTask(state, task);
        return null;
    }
    if (host === "agy" && input.fullyIdle !== true) return null;
    const continued =
        host === "agy"
            ? input.continuationActive === true || (typeof input.executionNum === "number" && input.executionNum > 0)
            : input.stop_hook_active === true;
    if (continued) closeTask(state, task);
    const closed = state.closedContractTask === task || state.closedContractTasks?.includes(task);
    const active = new Set(roots.map((root) => resolve(root)));
    const issues = new Set();
    const report = (check, finding) => {
        if (check.task === task && !closed) issues.add(`${describeStale(finding)} (changed in ${check.file})`);
    };
    if (state.pendingContractChecks?.length) {
        state.pendingContractChecks = state.pendingContractChecks.filter((check) => {
            if (!active.has(check.root)) return true;
            const breaks = recheckBreaks(check, editedInPrompt(state, check.root));
            for (const { symbol, reason, callers } of breaks ?? []) {
                // Report one line per distinct broken file first so repeated sites in one file cannot crowd out others.
                const seenFiles = new Set();
                const first = [],
                    rest = [];
                for (const c of callers) {
                    if (seenFiles.has(c.file)) rest.push(c);
                    else {
                        seenFiles.add(c.file);
                        first.push(c);
                    }
                }
                for (const { file, line } of [...first, ...rest])
                    report(check, { path: file, line, text: `${symbol} ${reason}` });
            }
            return breaks?.length !== 0;
        });
    }
    if (state.pendingDriftChecks?.length) {
        state.pendingDriftChecks = state.pendingDriftChecks.filter((check) => {
            if (!active.has(check.root)) return true;
            const refs = recheckRuntimeArtifactDrift(check.root, {
                ...check,
                ...check.change,
                editedFiles: editedInPrompt(state, check.root),
            });
            if (!refs) return true;
            if (!refs.length) return false;
            for (const ref of refs) report(check, { path: check.artifactPath, ...ref });
            return true;
        });
    }
    if (!issues.size) return null;
    closeTask(state, task);
    return (
        "[plexer] Verify these apparent contract mismatches before reporting success. Check the affected callers and run a targeted test if available. Report anything unresolved.\n" +
        fitLines([...issues], 800)
    );
}
