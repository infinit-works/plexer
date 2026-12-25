import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { isStillProvided } from '../../blast/oracle/callers.js';
import { extractExportedSymbols } from '../../blast/oracle/exports.js';
import {
    extractRemovedCliFlags, recheckContractCallers, recheckRuntimeArtifactDrift,
} from '../../blast/oracle/recheck.js';
import { diffCodeContractSnapshots } from '../../graph/contract-facts.js';
import { truncateUtf8Bytes } from '../../util/truncate.js';
import { promptDigest } from '../session.js';

const CONTRACT_CHECK_FILE_RE = /\.(?:[mc]?[jt]sx?|pyi?|go|rs|luau?)$/i;
const VERIFIED_RELATIONS = new Set(['workflow_link', 'manifest_link', 'mount_link', 'dynamic_load', 'schema_link', 'doc_link']);

/** Identifies one user request. Claude Code sends `prompt_id`; Codex sends `turn_id`. */
export function contractTask(state, input, host) {
    if (host === 'agy') return input.conversationId
        ? `agy:${state.lastProcessedStep ?? -1}:${promptDigest(state.lastProcessedPrompt) ?? ''}` : null;
    const turn = input.turn_id ?? input.prompt_id;
    return turn && input.session_id ? `turn:${turn}` : null;
}

/** Callers were written for the signature before the first edit, so that one is kept when more edits follow. */
export function rememberContractChecks(state, root, findings, task) {
    let pending = state.pendingContractChecks ?? [];
    for (const { file, symbol, callers, beforeMinArgs } of findings) {
        if (!CONTRACT_CHECK_FILE_RE.test(file)) continue;
        const same = (c) => c.root === root && c.file === file && c.symbol === symbol;
        const earlier = pending.find(same);
        const byFile = new Map([...(earlier?.callers ?? []), ...callers].map((c) => [c.file, c]));
        pending = [...pending.filter((c) => !same(c)), {
            root, file, symbol, callers: [...byFile.values()], beforeMinArgs: earlier?.beforeMinArgs ?? beforeMinArgs, task,
        }];
    }
    if (pending.length) state.pendingContractChecks = pending.slice(-8);
}

/** How the flags, env vars, routes, and columns a file defines differ after an edit. Null when they do not. */
export const contractDelta = (root, file, beforeText, afterText, mountPrefixes = []) =>
    diffCodeContractSnapshots(beforeText, afterText, file, { rootDir: root, skipBeforeDiskDeps: true, mountPrefixes });

const countWildcardPaths = (text) => text.match(/["'`]\/[^"'`\s]*\*/g)?.length ?? 0;

/** The part in which two names differ, for a name that code puts together from pieces. */
function differingParts(a, b) {
    let start = 0, end = 0;
    while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
    while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
    return [a.slice(start, a.length - end), b.slice(start, b.length - end)];
}

/** Before the key, code that reads an env var: `process.env.KEY`, `os.environ["KEY"]`, `getenv("KEY")`, `env::var("KEY")`. */
const ENV_READ_RE = /(\b(?:env|environ|getenv|Getenv|LookupEnv)(?:::var(?:_os)?|!)?(?:\??\.get)?(?:\??\.|(?:\?\.)?\[\s*["'`]|\(\s*["'`]))([A-Z][A-Z0-9_]{3,})\b/g;
const shortHash = (text) => createHash('sha256').update(text).digest('base64url').slice(0, 10);

/** The lines that read env vars, as their keys, the rest of the line, and the line before. Hashed, because a session file holds no source. */
function envLines(text) {
    const found = [];
    let before = '';
    for (const line of text.split('\n')) {
        const keys = [...line.matchAll(ENV_READ_RE)].map((m) => m[2]);
        if (keys.length) found.push({ keys, line: shortHash(line), rest: shortHash(line.replace(ENV_READ_RE, '$1')), before: shortHash(before), falls: /\?\?|\|\||\bor\b/.test(line) });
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

/** Renamed env keys: a line in the same place that changed in nothing but the key. Any other new key may be unrelated. */
function renamedEnvKeys(linesBefore, afterText) {
    if (!linesBefore.length) return [];
    const linesAfter = envLines(afterText), without = (lines, others) => {
        const known = new Set(others.map(({ line }) => line));
        return lines.filter(({ line }) => !known.has(line));
    };
    const gone = without(linesBefore, linesAfter), fresh = without(linesAfter, linesBefore);
    const goneLines = new Set(gone.map(({ line }) => line)), freshLines = new Set(fresh.map(({ line }) => line)), pairs = [];
    for (const old of gone) {
        const at = fresh.findIndex((line) => line.rest === old.rest && (line.before === old.before || (freshLines.has(line.before) && goneLines.has(old.before))));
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
    const afterLines = new Set(afterText.split('\n')), goneLines = beforeText.split('\n').filter((line) => !afterLines.has(line));
    const becomes = ([a, b]) => goneLines.some((line) => line.includes(a) && afterLines.has(line.replaceAll(a, b)));
    const readWhole = new Set([...beforeText.matchAll(ENV_READ_RE)].map((m) => m[2]));
    return removedEnvKeys.filter((key) => !readWhole.has(key)).flatMap((key) => addedEnvKeys.map((newKey) => [key, newKey]))
        .filter((pair) => becomes(pair) || becomes(differingParts(...pair)));
}

/** What the edit removed or newly requires, in the form the rechecker takes. Null when nothing others rely on changed. */
function contractChange({ root, file, beforeText, afterText }, delta, linesBefore) {
    const removedExports = [], signatureChanges = [];
    if (CONTRACT_CHECK_FILE_RE.test(file)) {
        const beforeExports = extractExportedSymbols(beforeText, file), afterExports = extractExportedSymbols(afterText, file);
        for (const [symbol, before] of beforeExports) {
            const after = afterExports.get(symbol);
            if (!after) {
                if (symbol.length >= 3 && !isStillProvided(root, file, afterText, symbol, { afterExports, beforeExports })) removedExports.push(symbol);
                continue;
            }
            if (!before?.callable || !after.callable || symbol.length < 2) continue;
            const beforeKeys = before.requiredObjectKeys ?? [];
            const needsMore = after.minRequiredArgs > before.minRequiredArgs || (after.requiredObjectKeys ?? []).some((k) => !beforeKeys.includes(k));
            if (needsMore) signatureChanges.push({
                symbol, beforeMinArgs: before.minRequiredArgs, isClass: after.kind === 'class',
                ...(beforeKeys.length ? { beforeRequiredObjectKeys: beforeKeys } : {}),
            });
        }
    }
    const addsWildcard = countWildcardPaths(afterText) > countWildcardPaths(beforeText);
    const change = {
        tokens: [...new Set([...extractRemovedCliFlags(beforeText, afterText), ...removedExports])].slice(0, 12),
        renamedEnvKeys: [...new Set([...renamedEnvKeys(linesBefore, afterText), ...(delta ? renamedEnvPieces(delta, beforeText, afterText) : [])].map((pair) => pair.join(' ')))],
        signatureChanges: signatureChanges.slice(0, 6),
        requiredAdditions: [...new Set([...(delta?.addedRequiredCliFlags ?? []), ...(delta?.addedRequiredFields ?? [])])].slice(0, 8),
        requiredSchemaCols: delta?.addedSchemaCols ?? [],
        // A wildcard that comes in with the edit may serve the routes it removed.
        removedRoutes: addsWildcard ? [] : delta?.removedHttpPaths ?? [],
        removedMethods: addsWildcard ? [] : delta?.removedHttpMethods ?? [],
    };
    return Object.values(change).some((list) => list.length) ? change : null;
}

/** Adds a later edit's changes. The first edit of a symbol knows the signature its callers were written for. */
function mergeChange(earlier, later) {
    if (!earlier) return later;
    const merged = {};
    for (const key of Object.keys(later)) {
        const byName = new Map([...later[key], ...(earlier[key] ?? [])].map((item) => [item.symbol ?? item, item]));
        merged[key] = [...byName.values()].slice(0, 12);
    }
    return merged;
}

const editedInPrompt = (state, root) => (state?.editedFilesInPrompt ?? [])
    .filter((entry) => entry.startsWith(`${root}::`)).map((entry) => entry.slice(root.length + 2));

/**
 * Checks every linked file against the edit and returns the stale references found on disk.
 * Findings other than docs are kept for the end of the turn. A stale doc is not worth another model turn.
 */
export function findStaleLinks(state, root, { file, beforeText, afterText, links, mountPrefixes = [], task = null, delta }) {
    if (!root || !file || !beforeText || !afterText) return [];
    const targets = (links ?? []).filter((link) => VERIFIED_RELATIONS.has(link.relation) && link.path);
    if (!targets.length) return [];
    if (delta === undefined) delta = contractDelta(root, file, beforeText, afterText, mountPrefixes);
    const change = contractChange({ root, file, beforeText, afterText }, delta, firstEnvLines(state, task, `${root}::${file}`, beforeText));
    if (!change) return [];
    let pending = state?.pendingDriftChecks ?? [];
    const findings = [], editedFiles = editedInPrompt(state, root);
    for (const { path: artifactPath, relation, via } of targets) {
        const check = { root, file, artifactPath, relation, via, mountPrefixes };
        const refs = recheckRuntimeArtifactDrift(root, { ...check, ...change, editedFiles });
        for (const ref of refs ?? []) findings.push({ file, relation, ...ref, path: ref.path ?? artifactPath });
        if (!state || !task || relation === 'doc_link' || refs?.length === 0) continue;
        const same = (c) => c.root === root && c.file === file && c.artifactPath === artifactPath;
        const earlier = pending.find(same)?.change;
        pending = [...pending.filter((c) => !same(c)), { ...check, change: mergeChange(earlier, change), task }];
    }
    if (state && task && pending.length) state.pendingDriftChecks = pending.slice(-16);
    return findings;
}

const describeStale = ({ path, line, text }) => `${path}${line ? `:L${line}` : ''} ${text}`;

/** Keeps whole lines within the limit and says how many did not fit. */
function fitLines(lines, maxBytes, prefix = '') {
    const kept = [];
    let used = 0;
    for (const line of lines) {
        const text = prefix + truncateUtf8Bytes(line, maxBytes - 40);
        const bytes = Buffer.byteLength(text, 'utf8') + 1;
        if (kept.length && used + bytes > maxBytes - 24) break;
        kept.push(text);
        used += bytes;
    }
    if (kept.length < lines.length) kept.push(`${prefix}${lines.length - kept.length} more`);
    return kept.join('\n');
}

/** One line per stale reference. */
export const formatStaleFindings = (findings, { maxBytes = 420 } = {}) =>
    fitLines([...new Set(findings.map(describeStale))], maxBytes, '⚠ stale: ') || null;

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
    if (host === 'agy' && (input.error || input.terminationReason !== 'NO_TOOL_CALL')) {
        closeTask(state, task);
        return null;
    }
    if (host === 'agy' && input.fullyIdle !== true) return null;
    const continued = host === 'agy'
        ? input.continuationActive === true || (typeof input.executionNum === 'number' && input.executionNum > 0)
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
            const callers = recheckContractCallers(check.root, check);
            if (!callers) return true;
            if (!callers.length) return false;
            for (const caller of callers) report(check, { path: caller.file, ...caller });
            return true;
        });
    }
    if (state.pendingDriftChecks?.length) {
        state.pendingDriftChecks = state.pendingDriftChecks.filter((check) => {
            if (!active.has(check.root)) return true;
            const refs = recheckRuntimeArtifactDrift(check.root, { ...check, ...check.change, editedFiles: editedInPrompt(state, check.root) });
            if (!refs) return true;
            if (!refs.length) return false;
            for (const ref of refs) report(check, { path: check.artifactPath, ...ref });
            return true;
        });
    }
    if (!issues.size) return null;
    closeTask(state, task);
    return '[plexer] Verify these apparent contract mismatches before reporting success. Check the affected callers and run a targeted test if available. Report anything unresolved.\n'
        + fitLines([...issues], 800);
}
