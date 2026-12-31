/** After an edit: what it broke, the files linked to it, and the lines that the agent has to read again. */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { detectTestRunner, formatTargetedTestCommand, resolveCargoTestTarget } from "../../../config/test-runner.js";
import { loadGraphCached } from "../../../context/graph-store.js";
import { linkTestsForGraph } from "../../../context/test-links.js";
import { flushWiringJsonIfDirty, isSqliteWiringDirty, openSqliteStore } from "../../../storage/sqlite-store.js";
import { checkSwarmEditCollision } from "../../agy/swarm-sync.js";
import { recordWorkingSetEdit } from "../../agy/working-set.js";
import { contentHash } from "../../../util/id.js";
import { isFileLikeNode, isWithinRoot, tryRealpath } from "../../../util/fs.js";
import { contextDirFor, isLexicallyWithin, isTestPath, toPosixPath } from "../../../util/paths.js";
import {
    clearReadWarnings,
    invalidateEditedSpans,
    isOutsideRelativePath,
    normalizeRelFile,
    plural,
    resolveSafeRepoFile,
    spanRange,
} from "../../../util/spans.js";
import { checkSyntaxDeltaSync } from "../../../graph/ast-guard.js";
import { grammarNameOf, grammarOf, parseWasm } from "../../../graph/grammars.js";
import { keepLastTrees } from "../../../graph/last-trees.js";
import { normalizeLuauForParse } from "../../../graph/luau/normalize.js";
import { acquireLock, patchStats, readStats, releaseLock, updateLockPid } from "../../../util/state.js";
import { claudeScriptPath } from "../../../util/claude-paths.js";
import { truncateUtf8Bytes } from "../../../util/truncate.js";
import { isIgnoredTouchedPath } from "../../agy-transcript.js";
import { labelPrefixForRepo, resolveHookMiddlewareCfg } from "../../agy-context.js";
import { formatBlastRadius, formatPostEditImpactAdvisory } from "../../format.js";
import { breaksOf, findBreaksOfGone, findDiffBreaks, formatBreaks, uncheckedNote } from "../../../blast/breaks.js";
import { readPreImageFilesBatch } from "../../../blast/diff.js";
import { readEdit } from "../../../blast/broken-uses.js";
import { buildConstantIndex, collectMountedRouterPrefixes, constantsIn } from "../../../graph/contract-facts.js";
import { findParallelSiblingImpls, formatParallelSiblingsStrip } from "../../../graph/about.js";
import {
    contractDelta,
    editedInPrompt,
    findStaleLinks,
    formatStaleFindings,
    rememberBreaks,
    rememberUnfinished,
    wholeTextBefore,
} from "../contract-checks.js";
import { filterFindingsToTouchedNewDebt, runPostEditAstGuard, warmAstSlopModule } from "../ast-guard.js";
import { collectCoupledArtifacts } from "../drift-links.js";
import { collectPostEditLspAdvisory } from "../lsp-delta.js";
import { findLinkedFiles, isNewList } from "./linked-files.js";
import { diffChunkLines, extractEditChunks, resolveEdit } from "./before-text.js";

const HASH_COMMENT_EXTS = new Set(
    ".py .pyi .pyw .sh .bash .zsh .fish .rb .yml .yaml .toml .pl .r .jl .tf .hcl .ps1 .mk .cfg .conf".split(" "),
);
const DASH_COMMENT_EXTS = new Set(".lua .luau .sql .hs .elm .ada .vhdl".split(" "));
const SEMI_COMMENT_EXTS = new Set(".lisp .lsp .cl .clj .cljs .cljc .edn .scm .rkt .ini .asm .s".split(" "));

export function resolveRepoRel(repoRoot, targetPath) {
    if (!repoRoot || !targetPath) return null;
    const absPath = resolve(isAbsolute(targetPath) ? targetPath : join(repoRoot, targetPath));
    const rel = normalizeRelFile(relative(resolve(repoRoot), absPath));
    return !isOutsideRelativePath(rel) ? { absPath, rel } : null;
}

const loadGraphForRepo = (repoRoot, opts) =>
    typeof opts?.getGraph === "function" ? opts.getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot));
const readDiskLinesSafe = (p, repoRoot = null) => {
    try {
        if (!p) return null;
        if (repoRoot) {
            const absRepo = resolve(repoRoot),
                realRepo = tryRealpath(absRepo);
            const rel = normalizeRelFile(relative(absRepo, resolve(p)));
            const safe =
                realRepo && !isOutsideRelativePath(rel)
                    ? resolveSafeRepoFile(absRepo, realRepo, rel, { maxBytes: 2 * 1024 * 1024 })
                    : null;
            return safe ? readFileSync(safe.realFile, "utf8").split(/\r?\n/) : null;
        }
        return existsSync(p) ? readFileSync(p, "utf8").split(/\r?\n/) : null;
    } catch {
        return null;
    }
};
const getFileNodes = (g, rel) => g?._nodesByPath?.get(rel) ?? (g?.nodes ?? []).filter((n) => n.path === rel);

const underPlexer = (dir, file) => {
    const absDir = resolve(dir),
        absFile = resolve(absDir, file);
    return isLexicallyWithin(contextDirFor(absDir), absFile) || isLexicallyWithin(join(absDir, "plexer"), absFile);
};

export function editTargetsByPath(input, dir) {
    const out = new Map();
    const pushPath = (raw) => {
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        if (!trimmed) return;
        const abs = isAbsolute(trimmed) ? trimmed : join(dir, trimmed);
        if (!out.has(abs)) out.set(abs, null);
        return abs;
    };
    const direct = input?.tool_input?.file_path ?? input?.file_path;
    if (typeof direct === "string" && direct.trim()) pushPath(direct);
    const patchText = String(
        input?.tool_input?.command ??
            input?.tool_input?.cmd ??
            input?.tool_input?.patch ??
            input?.tool_input?.input ??
            input?.toolCall?.args?.command ??
            input?.toolCall?.args?.cmd ??
            input?.toolCall?.args?.patch ??
            input?.toolCall?.args?.input ??
            "",
    );
    if (patchText) {
        let edits = null,
            before = [],
            after = [];
        const flush = () => {
            if (edits && (before.length || after.length))
                edits.push({ old_string: before.join("\n"), new_string: after.join("\n") });
            before = [];
            after = [];
        };
        for (const line of patchText.split(/\r?\n/)) {
            const m = /^\*\*\*[ \t]+((?:Add|Update|Delete)[ \t]+File|Move[ \t]+to):[ \t]+(.+)$/.exec(line);
            if (m) {
                flush();
                const path = pushPath(m[2]);
                edits = null;
                if (path) {
                    if (!out.get(path)) out.set(path, { edits: [] });
                    if (/^(?:Update|Move)/.test(m[1])) edits = out.get(path).edits;
                }
            } else if (edits) {
                if (line.startsWith("-")) before.push(line.slice(1));
                else if (line.startsWith("+")) after.push(line.slice(1));
                else flush();
            }
        }
        flush();
    }
    return out;
}

export function editedFilePaths(input, dir) {
    return [...editTargetsByPath(input, dir).keys()];
}

function _editedFilePath(input, dir) {
    const direct = input?.tool_input?.file_path ?? input?.file_path;
    if (typeof direct === "string" && direct.trim()) return direct;
    const all = editedFilePaths(input, dir);
    return all[0] ?? null;
}

export function recordFileEdit(dir, file, opts = {}) {
    const absDir = resolve(dir),
        absFile = file ? resolve(absDir, file) : "";
    if (!file || underPlexer(dir, file) || !isWithinRoot(absFile, absDir, { allowEqual: false })) return null;
    patchStats(dir, {
        dirty: true,
        staleCount: Math.max(1, (readStats(dir)?.staleCount ?? 0) + 1),
        lastFile: basename(file),
    });
    if (opts?.skipBlast) return true;
    const w = loadGraphCached(contextDirFor(dir));
    return w ? formatBlastRadius(w, file, 8, dir) : null;
}

export function triggerBackgroundSync(dir) {
    const token = randomUUID();
    if (!existsSync(dir) || !existsSync(contextDirFor(dir)) || !acquireLock(dir, token)) return false;
    try {
        patchStats(dir, { syncing: true });
        const child = spawn(process.execPath, [claudeScriptPath("sync-run.js"), dir, token], {
            detached: true,
            stdio: "ignore",
        });
        if (child.pid) updateLockPid(dir, child.pid, token);
        child.unref();
        return true;
    } catch {
        patchStats(dir, { syncing: false });
        releaseLock(dir, process.pid, token);
        return false;
    }
}

export function handleStop(_input, dir) {
    const ctxDir = contextDirFor(dir);
    if (!existsSync(dir) || !existsSync(ctxDir)) return;
    if (readStats(dir)?.dirty) {
        triggerBackgroundSync(dir);
        return;
    }
    if (isSqliteWiringDirty(ctxDir)) {
        try {
            flushWiringJsonIfDirty(ctxDir);
        } catch (err) {
            if (process.env.PLEXER_DEBUG) console.warn(`[plexer] wiring flush failed: ${err?.message ?? err}`);
        }
    }
}

function findChunkStartLineOnDisk(diskLines, needleLines) {
    if (!diskLines?.length || !needleLines?.length) return 0;
    let hit = 0;
    for (let i = 0; i <= diskLines.length - needleLines.length; i++) {
        if (diskLines[i] !== needleLines[0]) continue;
        let ok = true;
        for (let j = 1; j < needleLines.length; j++)
            if (diskLines[i + j] !== needleLines[j]) {
                ok = false;
                break;
            }
        if (!ok) continue;
        if (hit) return 0;
        hit = i + 1;
    }
    return hit;
}

export function isPureCommentOrWhitespaceEdit(chunks, editedFile = "") {
    if (!chunks?.length) return false;
    const ext = editedFile ? extname(String(editedFile)).toLowerCase() : "",
        base = editedFile ? basename(String(editedFile)).toLowerCase() : "";
    const allowSlashComment =
        !ext || (!HASH_COMMENT_EXTS.has(ext) && !DASH_COMMENT_EXTS.has(ext) && !SEMI_COMMENT_EXTS.has(ext));
    const isComment = (line) => {
        const t = String(line ?? "").trim();
        if (!t) return true;
        if (t.startsWith("//")) return allowSlashComment;
        if (t.startsWith("#"))
            return (
                HASH_COMMENT_EXTS.has(ext) ||
                base === "makefile" ||
                base === "dockerfile" ||
                base.startsWith("dockerfile.")
            );
        if (t.startsWith("--")) return DASH_COMMENT_EXTS.has(ext);
        if (t.startsWith(";")) return SEMI_COMMENT_EXTS.has(ext);
        return t.startsWith("/*") && /^(?:\/\*[\s\S]*?\*\/\s*)+$/.test(t) && !t.replace(/\/\*[\s\S]*?\*\//g, "").trim();
    };
    let saw = false;
    for (const c of chunks) {
        const { changedOld, changedNew } = diffChunkLines(c.oldText, c.newText);
        if (!changedOld.length && !changedNew.length) continue;
        saw = true;
        if ([...changedOld, ...changedNew].some((l) => !isComment(l))) return false;
    }
    return saw;
}

function computeTouchedLinesFromChunks(chunks, diskLines) {
    if (!chunks?.length) return [];
    const touched = new Set();
    for (const c of chunks) {
        const { oldLines, newLines, prefixLen, changedOld, changedNew } = diffChunkLines(c.oldText, c.newText);
        if (!changedOld.length && !changedNew.length) continue;
        let start = c.startLine > 0 ? c.startLine : 0;
        if (!start && diskLines) {
            const findOffset = (lines) => {
                const h = lines.length ? findChunkStartLineOnDisk(diskLines, lines) : 0;
                return h ? Math.max(1, h - prefixLen) : 0;
            };
            start =
                (c.newText && findChunkStartLineOnDisk(diskLines, newLines)) ||
                findOffset(changedNew) ||
                (c.oldText && findChunkStartLineOnDisk(diskLines, oldLines)) ||
                findOffset(changedOld);
        }
        if (start > 0)
            for (let ln = start + prefixLen, end = start + prefixLen + Math.max(changedNew.length, 1); ln < end; ln++)
                touched.add(ln);
    }
    return [...touched].sort((a, b) => a - b);
}

function invalidateSpansForEditChunks(seenSpans, key, chunks, diskLines) {
    if (!seenSpans || !key) return;
    if (!chunks?.length) {
        invalidateEditedSpans(seenSpans, key, 1);
        return;
    }
    let minChg = Infinity,
        maxChg = 0,
        hasDelta = false;
    for (const c of chunks) {
        const { oldLines, newLines, prefixLen, suffixLen } = diffChunkLines(c.oldText, c.newText);
        if (oldLines.length !== newLines.length) hasDelta = true;
        const start =
            c.startLine > 0 ? c.startLine : diskLines && c.newText ? findChunkStartLineOnDisk(diskLines, newLines) : 0;
        if (start <= 0) {
            invalidateEditedSpans(seenSpans, key, 1);
            return;
        }
        minChg = Math.min(minChg, start + prefixLen);
        maxChg = Math.max(maxChg, Math.max(start + prefixLen, start + newLines.length - 1 - suffixLen));
    }
    if (!Number.isFinite(minChg) || minChg <= 1 || hasDelta) {
        invalidateEditedSpans(seenSpans, key, Number.isFinite(minChg) && minChg > 1 ? minChg : 1);
        return;
    }
    const existing = seenSpans[key];
    if (!existing?.length) return;
    const kept = [];
    for (const [s, e] of existing) {
        if (e < minChg || s > maxChg) kept.push([s, e]);
        else {
            if (s < minChg) kept.push([s, minChg - 1]);
            if (e > maxChg) kept.push([maxChg + 1, e]);
        }
    }
    if (kept.length) seenSpans[key] = kept;
    else delete seenSpans[key];
}

export function markEditMutationOnState(agyState) {
    if (agyState && typeof agyState === "object") {
        Object.assign(agyState, {
            editedInPrompt: true,
            editSeq: (Number(agyState.editSeq) || 0) + 1,
            seenSearchKeys: [],
            lastBlockedSearchKey: null,
            blockedSearchKeys: [],
        });
    }
}

export function clearTurn0SeenKey(agyState, ...paths) {
    const targets = paths.filter(Boolean).map(normalizeRelFile);
    const keep = (k) => {
        const nk = normalizeRelFile(k);
        return !targets.some((t) => nk === t || nk.endsWith(`/${t}`) || t.endsWith(`/${nk}`));
    };
    if (agyState.turn0SeenKeys?.length) agyState.turn0SeenKeys = agyState.turn0SeenKeys.filter(keep);
}

function resolveEditedSymbolsFromGraph(graph, rel, touchedLines) {
    const nodes =
        graph && rel && touchedLines?.length
            ? getFileNodes(graph, rel).filter((n) => !isFileLikeNode(n) && n.name)
            : [];
    if (!nodes.length) return [];
    const matched = [],
        seen = new Set();
    const smallestFirst = nodes
        .map((node) => ({ node, range: spanRange(node.span) }))
        .filter(({ range }) => range)
        .sort((a, b) => a.range.end - a.range.start - (b.range.end - b.range.start));
    for (const line of touchedLines) {
        const best = smallestFirst.find(({ range }) => line >= range.start && line <= range.end)?.node;
        if (best && !seen.has(best.id)) {
            seen.add(best.id);
            matched.push(best);
        }
    }
    return matched;
}

const EDIT_BURST_WINDOW_MS = 1500;
const EDIT_BURST_THRESHOLD = 2;
const EDIT_REFRESH_COALESCE_MS = 60;
const CLAUDE_MAX_ADVISORY_BYTES = 600;
const editBurstByKey = new Map();
const pendingNotifyByRepo = new Map();

export function resetEditBurstState() {
    editBurstByKey.clear();
    for (const entry of pendingNotifyByRepo.values()) {
        if (entry.timer) clearTimeout(entry.timer);
    }
    pendingNotifyByRepo.clear();
}

function recordEditBurst(repoRoot, { sessionId = null, promptTurn = 0, now = Date.now() } = {}) {
    if (!repoRoot) return { count: 1, coalescedBurst: false, skipStatsWrite: false };
    const key = `${resolve(repoRoot)}\0${sessionId || "default"}\0t${Number(promptTurn) || 0}`;
    const prev = editBurstByKey.get(key);
    const inWindow = Boolean(prev && now - prev.lastMs <= EDIT_BURST_WINDOW_MS);
    const count = inWindow ? prev.count + 1 : 1;
    const statsPatched = inWindow ? prev.statsPatched : false;
    if (!prev && editBurstByKey.size >= 64) editBurstByKey.delete(editBurstByKey.keys().next().value);
    editBurstByKey.delete(key);
    editBurstByKey.set(key, { count, lastMs: now, statsPatched });
    const coalescedBurst = count >= EDIT_BURST_THRESHOLD;
    return { count, coalescedBurst, skipStatsWrite: coalescedBurst && statsPatched };
}

function markBurstStatsPatched(repoRoot, sessionId = null, promptTurn = 0) {
    if (!repoRoot) return;
    const entry = editBurstByKey.get(`${resolve(repoRoot)}\0${sessionId || "default"}\0t${Number(promptTurn) || 0}`);
    if (entry) entry.statsPatched = true;
}

export const notifyFileEditedAsync = (fn, repoRoot, editedFile, { coalescedBurst = false } = {}) => {
    if (typeof fn !== "function") return;
    const defer = typeof setImmediate === "function" ? setImmediate : (cb) => setTimeout(cb, 0);
    const runSafe = (r, f) => {
        try {
            fn(r, f);
        } catch {
            /* ignore */
        }
    };
    if (!repoRoot) return defer(() => runSafe(repoRoot, editedFile));
    const absRepo = resolve(repoRoot);
    const existing = pendingNotifyByRepo.get(absRepo);
    if (existing?.fn === fn) {
        existing.editedFile = editedFile;
        return;
    }
    const entry = { fn, repoRoot, editedFile, timer: null };
    const fire = () => {
        if (pendingNotifyByRepo.get(absRepo) === entry) pendingNotifyByRepo.delete(absRepo);
        runSafe(entry.repoRoot, entry.editedFile);
    };
    pendingNotifyByRepo.set(absRepo, entry);
    if (coalescedBurst) {
        entry.timer = setTimeout(fire, EDIT_REFRESH_COALESCE_MS);
        entry.timer.unref?.();
    } else defer(fire);
};

const MAX_ADVISORY_BYTES = 1400;
const MAX_VERIFY_HINT_BYTES = 115;
const OMITTED_ADVISORIES = "[plexer] More notices omitted. Run plexer diag and plexer blast --diff for details.";
const NON_PROD_VERIFY_EXT_RE =
    /\.(?:md|mdx|txt|rst|adoc|json|jsonc|json5|ya?ml|toml|ini|cfg|conf|lock|xml|html?|css|scss|sass|less|svg|sql|csv|tsv|env|log|snap|golden)$/i;
const NON_RUNNABLE_TEST_DIR_RE =
    /(?:^|\/)(?:archive|archives|fixtures?|testdata|__snapshots__|snapshots?|__mocks__|mocks?)\//i;
const HELPER_DIR_RE = /(?:^|\/)helpers?\//i;
const NAMED_AS_TEST_RE = /(?:^test_|_test\.|[.-](?:test|spec)\.|Tests?\.)/;
const NON_RUNNABLE_TEST_FILE_RE =
    /^(?:conftest\.py|__init__\.py|setup(?:[-_.]?tests?)?\.[cm]?[jt]sx?|(?:jest|vitest)\.setup\.[cm]?[jt]sx?|test[-_]?helpers?\.[a-z0-9]+|helpers?\.[cm]?[jt]sx?|fixtures?\.[a-z0-9]+)$/i;

function resolveAdvisoryMaxBytes(opts = {}) {
    if (opts.hostKind === "claude" || opts.maxBytes === 620) return CLAUDE_MAX_ADVISORY_BYTES;
    return opts.maxBytes ?? 780;
}

function packAdvisoryBlocks(blocks, state, { allowPartialOverflow = false } = {}) {
    for (const block of blocks) {
        const sep = state.kept.length > 0 ? 1 : 0;
        const bytes = Buffer.byteLength(block, "utf8") + sep;
        if (bytes <= state.remaining) {
            state.kept.push(block);
            state.remaining -= bytes;
            continue;
        }
        const avail = state.remaining - sep - (state.useFooter ? 1 : 0);
        if (!state.kept.length || (allowPartialOverflow && avail >= 64)) {
            state.kept.push(truncateUtf8Bytes(block, Math.max(16, avail)));
        }
        return false;
    }
    return true;
}

export function fitAdvisories(text, maxBytes = MAX_ADVISORY_BYTES) {
    if (!text || Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    // Keep indented caller lists with their headers. Drop impact summaries before diagnostics.
    const alerts = [],
        impacts = [];
    for (const block of text.split(/\n(?=\S)/)) {
        if (block === OMITTED_ADVISORIES) continue;
        if (
            block.startsWith("[plexer] post-edit impact for ") ||
            block.startsWith("[plexer] verify: ") ||
            block.startsWith("[plexer] Siblings: ")
        )
            impacts.push(block);
        else alerts.push(block);
    }
    const useFooter = maxBytes > CLAUDE_MAX_ADVISORY_BYTES;
    const state = {
        kept: [],
        remaining: maxBytes - (useFooter ? Buffer.byteLength(OMITTED_ADVISORIES, "utf8") : 0),
        useFooter,
    };
    if (packAdvisoryBlocks(alerts, state, { allowPartialOverflow: true })) {
        packAdvisoryBlocks(impacts, state);
    }
    return (useFooter ? [...state.kept, OMITTED_ADVISORIES] : state.kept).join("\n");
}

export function appendPendingAdvisory(agyState, msg) {
    if (!msg || !agyState || typeof agyState !== "object") return;
    const prior = agyState.pendingAdvisory;
    if (!prior?.includes(msg)) agyState.pendingAdvisory = fitAdvisories(prior ? prior + "\n" + msg : msg);
}

const editContextText = (chunks) => chunks.map((c) => `${c.oldText}\n${c.newText}`).join("\n");

const MAX_GUARD_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ADVISORY_FINDINGS = 4;
const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const EXT_TO_GUARD_LANG = Object.freeze({
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "jsx",
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "tsx",
    ".py": "python",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".kt": "kotlin",
    ".rb": "ruby",
    ".php": "php",
    ".cs": "c_sharp",
    ".swift": "swift",
    ".luau": "luau",
    ".lua": "lua",
    ".c": "c",
    ".cc": "cpp",
    ".cpp": "cpp",
    ".h": "c",
    ".hpp": "cpp",
});
let cachedAstSlopFn = null;

function inspectRootSyntaxErrors(root) {
    if (!root || root.hasError === false) return { errorCount: 0, firstErrorLine: null, firstErrorSnippet: "" };
    let errorCount = 0,
        firstErrorLine = null,
        firstErrorSnippet = "";
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        if (node.type === "ERROR" || node.isError || node.isMissing) {
            errorCount++;
            const ln = (node.startPosition?.row ?? 0) + 1;
            if (firstErrorLine === null || ln < firstErrorLine) {
                firstErrorLine = ln;
                firstErrorSnippet = String(node.text || "")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 60);
            }
            continue;
        }
        if (node.hasError === false) continue;
        for (let c = (node.childCount || 0) - 1; c >= 0; c--) {
            const ch = node.child(c);
            if (ch && ch.hasError !== false) stack.push(ch);
        }
    }
    return { errorCount, firstErrorLine, firstErrorSnippet };
}

function collectSyntaxErrorFinding(filePath, root, beforeText, text) {
    if (beforeText === text) return null;
    const rawCheck = inspectRootSyntaxErrors(root);
    if (rawCheck.errorCount <= 0) return null;
    // Re-check through ast-guard so known Rust (&raw) and Luau grammar gaps never emit false positives.
    const delta = checkSyntaxDeltaSync(filePath, beforeText, text);
    if (!delta || delta.ok || delta.afterErrors <= delta.beforeErrors) return null;
    const ln = delta.firstErrorLine ?? rawCheck.firstErrorLine ?? 1;
    const snipText = delta.firstErrorSnippet || rawCheck.firstErrorSnippet;
    const snip = snipText ? ` ("${snipText}")` : "";
    return {
        rule: "syntax_error",
        severity: "critical",
        line: ln,
        endLine: ln,
        message: `${plural(delta.afterErrors, "parse error")}${snip} — fix syntax before running tests`,
    };
}

function normalizeTouchedSet(touchedLines) {
    if (!touchedLines) return null;
    if (touchedLines instanceof Set) return touchedLines.size > 0 ? touchedLines : null;
    if (!Array.isArray(touchedLines)) return null;
    const s = new Set();
    for (const item of touchedLines) {
        if (typeof item === "number" && Number.isFinite(item) && item >= 1) s.add(Math.floor(item));
    }
    return s.size > 0 ? s : null;
}

/** Parses `text` once into a tree-sitter tree shared across syntax checking and AST slop detection. */
function runSingleParseAstGuard(
    filePath,
    text,
    { beforeText, touchedLines, db, graph, repoRoot, checker, skipReinvention = false },
) {
    if (!filePath || !text || Buffer.byteLength(text, "utf8") > MAX_GUARD_FILE_BYTES) return [];
    const wasm = grammarNameOf(filePath);
    const grammar = grammarOf(wasm);
    if (!grammar) return null;
    const root = parseWasm(grammar, wasm === "luau" ? normalizeLuauForParse(text) : text, wasm);
    if (!root) return null;
    try {
        const syntaxFinding = collectSyntaxErrorFinding(filePath, root, beforeText, text);
        const findings = syntaxFinding ? [syntaxFinding] : [];
        const touchedSet = normalizeTouchedSet(touchedLines);
        let slopRaw = [];
        let beforeSlop = null;
        if (!syntaxFinding) {
            const touchedArr = touchedSet ? [...touchedSet].sort((a, b) => a - b) : undefined;
            const checkerPath =
                repoRoot && isAbsolute(filePath)
                    ? relative(resolve(repoRoot), resolve(filePath)).replace(/\\/g, "/")
                    : filePath;
            const cOpts = {
                lang: EXT_TO_GUARD_LANG[extname(String(filePath)).toLowerCase()] ?? null,
                touchedLines: touchedArr,
                db: skipReinvention ? null : (db ?? null),
                graph: graph ?? null,
                repoRoot: repoRoot ?? null,
                fastGuard: true,
                skipReinvention,
            };
            slopRaw = checker(checkerPath, text, { ...cOpts, root }) ?? [];
            if (beforeText && slopRaw.length > 0) beforeSlop = checker(checkerPath, beforeText, cOpts) ?? [];
        }
        for (const f of filterFindingsToTouchedNewDebt(slopRaw, touchedSet, beforeSlop)) {
            if (f.rule === "syntax_error" && syntaxFinding) continue;
            findings.push(f);
        }
        findings.sort((a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9) || a.line - b.line);
        return findings.slice(0, MAX_ADVISORY_FINDINGS);
    } catch (err) {
        if (process.env.PLEXER_DEBUG) console.warn(`[plexer] single-parse ast guard failed: ${err?.message ?? err}`);
        return null;
    } finally {
        root._tree?.delete?.();
    }
}

function runPostEditSyntaxAndSlopGuard({ repoRoot, editedFile, afterText, edit, touchedLines, graph, opts }) {
    const disabled = resolveHookMiddlewareCfg(repoRoot, opts).syntaxGuard === false;
    if (disabled || !afterText || edit.noOp) return [];
    const skipReinvention = Boolean(opts.coalescedBurst);
    let roDb = skipReinvention ? null : (opts.db ?? null);
    if (!roDb && !skipReinvention) {
        try {
            roDb = openSqliteStore(contextDirFor(repoRoot), { create: false, readOnly: true });
        } catch {
            roDb = null;
        }
    }
    const beforeText = edit.exact ? edit.beforeText : null;
    if (typeof opts.checkFileAstSlop !== "function" && cachedAstSlopFn) {
        const single = runSingleParseAstGuard(editedFile, afterText, {
            beforeText,
            touchedLines,
            db: roDb,
            graph,
            repoRoot,
            checker: cachedAstSlopFn,
            skipReinvention,
        });
        if (single !== null) return single;
    }
    return runPostEditAstGuard(editedFile, afterText, {
        beforeText,
        touchedLines,
        db: roDb,
        graph,
        repoRoot,
        checkFileAstSlop: opts.checkFileAstSlop,
        skipReinvention,
    });
}

/** How long the check of deleted and moved files can take, in milliseconds. */
const COMMAND_LIMIT_MS = 1500;
/** Files that a command changed get a note each up to this number. More of them are checked together. */
const MAX_NOTES = 8;
/** The texts of more files than this are not remembered to tell whether they come back. */
const MAX_REMEMBERED = 200;

/** Tells whether a file was already changed in this session. */
function editedInSession(agyState, prefix = "") {
    const edited = [...(agyState?.workingSet?.editedFiles ?? []), ...(agyState?.editedFilesInSession ?? [])];
    const known = new Set(edited.map((entry) => normalizeRelFile(entry?.path ?? entry)));
    return (path) => known.has(normalizeRelFile(`${prefix}${path}`));
}

/** What the edit changed for others. Null for a file without code, and when the text before the edit is unknown. */
function readChange(absRoot, rel, beforeText, afterText) {
    if (!beforeText || !afterText || beforeText === afterText) return null;
    try {
        return readEdit(absRoot, rel, beforeText, afterText);
    } catch (err) {
        if (process.env.PLEXER_DEBUG) console.warn(`[plexer] reading the edit failed: ${err?.message ?? err}`);
        return null;
    }
}

function findEditBreaks(change, absRoot, agyState) {
    try {
        return breaksOf(change, { edited: editedInPrompt(agyState, absRoot) });
    } catch (err) {
        if (process.env.PLEXER_DEBUG) console.warn(`[plexer] contract break check failed: ${err?.message ?? err}`);
        return [];
    }
}

function recordWorkingCapsuleAndConflicts({ repoRoot, rel, editedSyms, contractBreaks, impact, graph, opts }) {
    if (!opts?.workingCapsule?.recordEdit) return null;
    try {
        opts.workingCapsule.recordEdit(repoRoot, {
            sessionId: opts.sessionId || null,
            relFile: rel,
            symbols: editedSyms,
            contractBreaks: contractBreaks.map((c) => `${c.symbol} ${c.reason}`),
            driftLinks: impact?.driftLinks?.map((d) => d.target).filter(Boolean) ?? [],
        });
        if (opts.sessionId) {
            const conflicts = opts.workingCapsule.detectSessionConflicts(repoRoot, {
                sessionId: opts.sessionId,
                relFile: rel,
                symbols: editedSyms,
                graph,
            });
            const warning = opts.workingCapsule.formatConflictWarning(conflicts);
            if (warning) return warning;
        }
    } catch {
        /* non-fatal */
    }
    return null;
}

function isRunnableCoupledTestPath(absRoot, relPath, kind = null) {
    if (!relPath || typeof relPath !== "string") return false;
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    const isInlineRust = kind === "inline_rust_test" && norm.endsWith(".rs");
    if (!norm || (!isTestPath(norm) && !isInlineRust) || NON_PROD_VERIFY_EXT_RE.test(norm)) return false;
    const base = posix.basename(norm);
    if (NON_RUNNABLE_TEST_DIR_RE.test(norm) || NON_RUNNABLE_TEST_FILE_RE.test(base)) return false;
    if (HELPER_DIR_RE.test(norm) && !NAMED_AS_TEST_RE.test(base)) return false;
    if (/\.(?:py|go)$/.test(base) && !/^tests?[_.]|_test\.\w+$/.test(base)) return false;
    if (norm.endsWith(".rs")) {
        const cargoTarget = resolveCargoTestTarget(absRoot, norm);
        if (cargoTarget && cargoTarget.runnable === false) return false;
    }
    return true;
}

function resolveCoupledRunnableTests(absRoot, rel, graph, existingTests = null) {
    if (!rel || isTestPath(rel) || NON_PROD_VERIFY_EXT_RE.test(rel)) return [];
    const entries =
        Array.isArray(existingTests) && existingTests.length > 0
            ? existingTests.map((tf) => ({ testFile: tf, kind: null }))
            : graph?.nodes?.length
              ? (linkTestsForGraph(graph).testsForFile(rel) ?? [])
              : [];
    const out = [];
    const seen = new Set();
    for (const { testFile: tf, kind } of entries) {
        if (!tf || seen.has(tf) || !isRunnableCoupledTestPath(absRoot, tf, kind)) continue;
        seen.add(tf);
        out.push(tf);
        if (out.length >= 3) break;
    }
    return out;
}

const VERIFY_HINT_KEY_PREFIX = "verify::t";

function verifyHintKey(agyState, key) {
    const turn = Number(agyState?.promptTurnCount) || 0;
    return `${VERIFY_HINT_KEY_PREFIX}${turn}::${key}`;
}

function hasEmittedVerifyHint(agyState, key) {
    const list = Array.isArray(agyState?.emittedImpactKeys) ? agyState.emittedImpactKeys : [];
    return list.includes(verifyHintKey(agyState, key));
}

function markEmittedVerifyHint(agyState, key) {
    if (!agyState || typeof agyState !== "object" || !key) return;
    const turn = Number(agyState.promptTurnCount) || 0;
    const currentTurnPrefix = `${VERIFY_HINT_KEY_PREFIX}${turn}::`;
    const entry = `${currentTurnPrefix}${key}`;
    const prev = Array.isArray(agyState.emittedImpactKeys) ? agyState.emittedImpactKeys : [];
    if (prev.includes(entry)) return;
    const pruned = prev.filter(
        (k) => typeof k === "string" && (!k.startsWith(VERIFY_HINT_KEY_PREFIX) || k.startsWith(currentTurnPrefix)),
    );
    agyState.emittedImpactKeys = [...pruned, entry].slice(-64);
}

function resolveCompactTestCommand(absRoot, tests) {
    if (!absRoot || !Array.isArray(tests) || tests.length === 0) return "";
    try {
        const runner = detectTestRunner(absRoot);
        if (!runner || runner.kind === "unknown") return "";
        return formatTargetedTestCommand(runner, tests.slice(0, 1), absRoot);
    } catch {
        return ""; /* non-fatal */
    }
}

function formatQuietVerifyHint(rel, runnableTests, maxBytes) {
    const cap = Math.min(MAX_VERIFY_HINT_BYTES, maxBytes);
    const base = `[plexer] verify: plexer test ${rel}`;
    const topTest = Array.isArray(runnableTests) && runnableTests[0] ? posix.basename(runnableTests[0]) : "";
    if (topTest) {
        const withTest = `${base} (${topTest})`;
        if (Buffer.byteLength(withTest, "utf8") <= cap) return withTest;
    }
    return Buffer.byteLength(base, "utf8") <= cap ? base : truncateUtf8Bytes(base, cap, "...");
}

function joinPrefixAndImpact(rel, impact, astFindings, prefixLines, maxBytes, baseCap = maxBytes, testCmd = "") {
    if (!prefixLines.length) return formatPostEditImpactAdvisory(rel, impact, astFindings, { maxBytes, testCmd });
    const prefixBlock = prefixLines.join("\n"),
        remBytes = maxBytes - Buffer.byteLength(prefixBlock, "utf8") - 1;
    const budget = astFindings.length ? remBytes : Math.min(baseCap, remBytes);
    const rawBase =
        budget >= 80 ? formatPostEditImpactAdvisory(rel, impact, astFindings, { maxBytes: budget, testCmd }) : null;
    // Below a proven line, a bare list of links needs no heading.
    const onlyLinks = rawBase && !astFindings.length && !impact?.callers?.length && !impact?.tests?.length;
    const baseAdvisory = onlyLinks ? rawBase.slice(rawBase.indexOf("\n") + 1) : rawBase;
    return baseAdvisory ? `${prefixBlock}\n${baseAdvisory}` : prefixBlock;
}

function assembleQuietAdvisory(
    rel,
    restImpact,
    astFindings,
    prefixLines,
    maxBytes,
    verifiedEdit,
    { absRoot = null, graph = null, agyState = null } = {},
) {
    const runtimeDriftLinks = (restImpact?.driftLinks ?? []).filter((d) => d.relation !== "doc_link");
    const verifyKey = absRoot ? `${absRoot}::${rel}` : rel;
    if (!prefixLines.length && !astFindings.length) {
        if (runtimeDriftLinks.length > 0) {
            return formatPostEditImpactAdvisory(
                rel,
                { ...restImpact, callers: [], tests: [], driftLinks: runtimeDriftLinks },
                [],
                { maxBytes: Math.min(260, maxBytes) },
            );
        }
        if (verifiedEdit) {
            if (!hasEmittedVerifyHint(agyState, verifyKey)) {
                const runnableTests = resolveCoupledRunnableTests(absRoot, rel, graph, restImpact?.tests);
                if (runnableTests.length > 0) {
                    markEmittedVerifyHint(agyState, verifyKey);
                    return formatQuietVerifyHint(rel, runnableTests, maxBytes);
                }
            }
            return null;
        }
        const compactTests = (restImpact?.tests ?? []).slice(0, 2);
        if (!compactTests.length) return null;
        markEmittedVerifyHint(agyState, verifyKey);
        return formatPostEditImpactAdvisory(
            rel,
            { ...restImpact, callers: [], driftLinks: [], tests: compactTests },
            [],
            { maxBytes: Math.min(160, maxBytes), testCmd: resolveCompactTestCommand(absRoot, compactTests) },
        );
    }
    const hardTests = (restImpact?.tests ?? []).slice(0, 2);
    const hardImpact =
        runtimeDriftLinks.length || hardTests.length
            ? {
                  ...restImpact,
                  callers: [],
                  driftLinks: runtimeDriftLinks,
                  tests: hardTests,
              }
            : null;
    if (hardTests.length) markEmittedVerifyHint(agyState, verifyKey);
    const testCmd = hardTests.length ? resolveCompactTestCommand(absRoot, hardTests) : "";
    return joinPrefixAndImpact(rel, hardImpact, astFindings, prefixLines, maxBytes, 200, testCmd);
}

function appendSiblingParityLine(baseAdvisory, siblingLine, maxBytes) {
    if (!siblingLine) return baseAdvisory;
    if (!baseAdvisory) return Buffer.byteLength(siblingLine, "utf8") <= maxBytes ? siblingLine : null;
    const combined = `${baseAdvisory}\n${siblingLine}`;
    return Buffer.byteLength(combined, "utf8") <= maxBytes ? combined : baseAdvisory;
}

function assemblePostEditAdvisory({
    absRoot = null,
    graph = null,
    agyState = null,
    rel,
    impact,
    astFindings,
    contractBreaks,
    staleFindings,
    lspLine,
    radarLine,
    siblingLine = null,
    maxBytes,
    quietImpact = false,
    verifiedEdit = false,
}) {
    const compactHostCap = maxBytes <= CLAUDE_MAX_ADVISORY_BYTES;
    const contractLine = contractBreaks.length
        ? formatBreaks(contractBreaks, { maxBytes: Math.min(compactHostCap ? 340 : 420, maxBytes) })
        : null;
    const broken = new Set(contractBreaks.flatMap((b) => b.callers.map((c) => `${c.file}:L${c.line}`)));
    const staleLines = formatStaleFindings(
        staleFindings.filter((f) => !broken.has(`${f.path}:L${f.line}`)),
        { maxBytes: Math.min(compactHostCap ? 300 : 420, maxBytes) },
    );
    // Do not list a place again when a line above already says what is wrong with it.
    const places = `${contractLine ?? ""} ${staleLines ?? ""}`.split(/[\s,]+/);
    const shown = new Set(places),
        shownFiles = new Set(places.map((place) => place.replace(/:L\d+$/, "")));
    const unshown = (items) => (items ?? []).filter((item) => !shownFiles.has(item.target ?? item.path ?? item));
    const rawCallers = (impact?.callers ?? []).filter((c) => !shown.has(`${c.file}:L${c.line}`));
    const compactCallers = compactHostCap
        ? rawCallers.slice(0, 3).map((c) => (contractLine || staleLines ? { ...c, snippet: "" } : c))
        : rawCallers;
    const restImpact = impact && {
        ...impact,
        callers: compactCallers,
        driftLinks: unshown(impact.driftLinks),
        tests: unshown(impact.tests),
    };
    const prefixLines = [contractLine, staleLines, lspLine, radarLine].filter(Boolean);
    const testCmd =
        !quietImpact && restImpact?.tests?.length ? resolveCompactTestCommand(absRoot, restImpact.tests) : "";
    const rawAdvisory = quietImpact
        ? assembleQuietAdvisory(rel, restImpact, astFindings, prefixLines, maxBytes, verifiedEdit, {
              absRoot,
              graph,
              agyState,
          })
        : joinPrefixAndImpact(rel, restImpact, astFindings, prefixLines, maxBytes, maxBytes, testCmd);
    const fittedBase =
        rawAdvisory && Buffer.byteLength(rawAdvisory, "utf8") > maxBytes
            ? fitAdvisories(rawAdvisory, maxBytes)
            : rawAdvisory;
    const advisory = appendSiblingParityLine(fittedBase, siblingLine, maxBytes);
    return { advisory, impact: restImpact, astFindings, contractBreaks };
}

export function buildPostEditGuardAdvisory(repoRoot, editedFile, rel, agyState, toolArgs = null, opts = {}) {
    const diskLines = readDiskLinesSafe(editedFile, repoRoot);
    const edit = resolveEdit({
        repoRoot,
        rel,
        afterText: diskLines?.join("\n") ?? "",
        chunks: extractEditChunks(toolArgs),
        originalText: opts.originalText,
        isNewFile: opts.isNewFile,
        committed: opts.committed,
    });
    return analyzeEdit({ repoRoot, editedFile, rel, agyState, edit, diskLines, opts });
}

/**
 * What the files broke that a command deleted or moved. Their text comes from the last commit, so one that was never
 * committed is left out.
 */
function adviseOnGoneFiles(repoRoot, files, committed, agyState, opts) {
    const root = resolve(repoRoot),
        edited = editedInPrompt(agyState, root),
        end = performance.now() + COMMAND_LIMIT_MS,
        breaks = [];
    for (const file of files) {
        const text = committed.get(file);
        if (!text || performance.now() > end) continue;
        const found = findBreaksOfGone(root, file, text, { edited });
        if (found.length && opts.contractTask) rememberBreaks(agyState, root, file, text, found, opts.contractTask);
        breaks.push(...found);
    }
    return formatBreaks(breaks);
}

const ROUTE_DEFINITION_RE = /\.\s*(?:get|post|put|patch|delete|head|options|all|route)\s*\(\s*["'`](?:\/|["'`])/;

/** Router prefixes under which other files mount the routes this file defines. */
function adviseOnManyFiles(repoRoot, files, committed, agyState, opts) {
    const root = resolve(repoRoot),
        changed = files.map((path) => ({ path, status: "modified" }));
    const { breaks, unchecked } = findDiffBreaks(root, changed, { before: committed, limitMs: COMMAND_LIMIT_MS });
    if (opts.contractTask)
        for (const [file, found] of Map.groupBy(breaks, (one) => one.file))
            rememberBreaks(agyState, root, file, committed.get(file), found, opts.contractTask);
    const keyOf = ({ file, symbol, reason }) => `:${file}:${symbol}:${reason}`; // the same as for one file
    const found = formatBreaks(onlyNew(agyState, opts.contractTask, root, breaks, keyOf));
    return [found, unchecked.length && `⚠ ${uncheckedNote(unchecked)}`].filter(Boolean).join("\n");
}

/** False for a file that was checked with this text in the same task. `git stash pop` brings such files back. */
function isNewText(agyState, task, path, text) {
    const last = agyState.checkedTexts,
        earlier = last && last.task === task ? last.hashes : {},
        hash = contentHash(text);
    const isNew = earlier[path] !== hash;
    earlier[path] = hash;
    agyState.checkedTexts = { task, hashes: earlier };
    return isNew;
}

/** What a shell command broke. A file that is now as the last commit has it was not edited, but restored. */
export function adviseOnCommand(repoRoot, { changed, gone }, agyState, opts) {
    const committed = readPreImageFilesBatch(repoRoot, "HEAD", [...changed, ...gone]),
        texts = new Map();
    let edited = changed.filter((rel) => {
        const text = readDiskLinesSafe(join(repoRoot, rel), repoRoot)?.join("\n") ?? "";
        if (committed.get(rel)?.replaceAll("\r\n", "\n") === text) return false;
        texts.set(rel, text);
        return true;
    });
    if (edited.length <= MAX_REMEMBERED)
        edited = edited.filter((rel) => isNewText(agyState, opts.contractTask, resolve(repoRoot, rel), texts.get(rel)));
    recordSessionEditedFiles(agyState, edited, opts.prefix, repoRoot);
    for (const rel of edited) recordWorkingSetEdit(agyState, rel, null);
    const notes =
        edited.length > MAX_NOTES
            ? [adviseOnManyFiles(repoRoot, edited, committed, agyState, opts)]
            : edited.map((rel) => {
                  const options = { ...opts, committed: committed.get(rel) };
                  return buildPostEditGuardAdvisory(repoRoot, resolve(repoRoot, rel), rel, agyState, null, options)
                      .advisory;
              });
    const combined = [...notes, adviseOnGoneFiles(repoRoot, gone, committed, agyState, opts)]
        .filter(Boolean)
        .join("\n");
    if (!combined) return null;
    const capBytes =
        opts?.hostKind === "claude" || opts?.maxBytes !== undefined
            ? resolveAdvisoryMaxBytes(opts)
            : MAX_ADVISORY_BYTES;
    return fitAdvisories(combined, capBytes);
}

function mountPrefixesOf(graph, repoRoot, rel, beforeText) {
    if (!ROUTE_DEFINITION_RE.test(beforeText ?? "")) return [];
    const importers = new Set(
        getFileNodes(graph, rel)
            .flatMap((n) => graph._inEdges?.get(n.id) ?? [])
            .filter((e) => e.relation === "imports" || e.relation === "references" || e.relation === "calls")
            .map((e) => normalizeRelFile(graph._byId?.get(e.source)?.path ?? String(e.source).split("#")[0])),
    );
    importers.delete(rel);
    const files = [...importers, rel].slice(-24).map((relPath) => ({
        relPath,
        ...constantsIn(relPath, readDiskLinesSafe(join(repoRoot, relPath), repoRoot)?.join("\n") ?? ""),
    }));
    return [...(collectMountedRouterPrefixes(files, buildConstantIndex(files)).get(rel) ?? [])];
}

/**
 * A finding measured from the last commit can come up again on the next shell edit. Report it once per user request:
 * the file may have been reverted since an earlier one, in ways no hook sees.
 */
function onlyNew(agyState, task, scope, items, keyOf) {
    const earlier = agyState.reportedSinceCommit;
    const reported = earlier && earlier.task === task ? earlier.keys : [];
    const keyed = items.map((item) => [`${scope}:${keyOf(item)}`, item]);
    agyState.reportedSinceCommit = { task, keys: [...new Set([...reported, ...keyed.map(([key]) => key)])] };
    return keyed.filter(([key]) => !reported.includes(key)).map(([, item]) => item);
}

const noFindings = () => ({ advisory: null, impact: null, astFindings: [], contractBreaks: [] });

const touchesBlockComment = (chunks) =>
    chunks.some((c) => {
        const d = diffChunkLines(c.oldText, c.newText);
        return [...d.changedOld, ...d.changedNew].some((l) => l.includes("/*") || l.includes("*/"));
    });

function firstTouchedSymbol({ chunks, diskLines, repoRoot, rel, opts }) {
    try {
        const lines = computeTouchedLinesFromChunks(chunks, diskLines);
        return lines.length
            ? resolveEditedSymbolsFromGraph(loadGraphForRepo(repoRoot, opts), rel, lines)[0]?.name
            : null;
    } catch {
        return null; /* non-fatal */
    }
}

/** What the edit broke in other files. Remembers it for the check at the end of the turn. */
function breaksInOtherFiles({ absRoot, rel, beforeText }, change, agyState, task) {
    if (change && agyState) rememberUnfinished(agyState, absRoot, rel, beforeText, change.isUnfinished);
    const breaks = findEditBreaks(change, absRoot, agyState);
    if (breaks.length && agyState && task) rememberBreaks(agyState, absRoot, rel, beforeText, breaks, task);
    // The next edit often corrects the rest of the file. If it does not, the check at the end of the turn says so.
    return breaks
        .map((one) => ({ ...one, callers: one.callers.filter(({ file }) => file !== rel) }))
        .filter(({ callers }) => callers.length);
}

/** Places in linked files that still repeat what the edit changed, and whether it changed a contract at all. */
function findStale({ absRoot, rel, beforeText, afterText }, graph, edit, agyState, task) {
    const mountPrefixes = mountPrefixesOf(graph, absRoot, rel, beforeText);
    // Undefined when the text before the edit is unknown.
    const delta =
        beforeText && afterText ? contractDelta(absRoot, rel, beforeText, afterText, mountPrefixes) : undefined;
    if (edit.noOp) return { staleFindings: [], isContract: Boolean(delta), hasRuntimeLinks: false };
    const fileNodeIds = getFileNodes(graph, rel).map((n) => n.id);
    const links = collectCoupledArtifacts(graph, [rel], fileNodeIds, {
        contextText: editContextText(edit.chunks),
        maxItems: 64,
        everyLink: true,
    });
    const hasRuntimeLinks = links.some((l) => l.relation && l.relation !== "doc_link");
    const staleFindings = findStaleLinks(agyState, absRoot, {
        file: rel,
        beforeText,
        afterText,
        links,
        task,
        mountPrefixes,
        delta,
    });
    return { staleFindings, isContract: Boolean(delta), hasRuntimeLinks };
}

function analyzeEdit({ repoRoot, editedFile, rel, agyState, edit, opts, diskLines, trackEdit = false }) {
    const { chunks } = edit;
    const afterText = diskLines ? diskLines.join("\n") : "";
    if (agyState) isNewText(agyState, opts.contractTask, resolve(repoRoot, rel), afterText);
    if (edit.noOp && edit.sinceCommit) return noFindings();
    const pureComment = isPureCommentOrWhitespaceEdit(chunks, editedFile);
    const touchesBlockDelim = pureComment && touchesBlockComment(chunks);
    if (pureComment && !touchesBlockDelim) {
        if (trackEdit)
            recordWorkingSetEdit(agyState, rel, firstTouchedSymbol({ chunks, diskLines, repoRoot, rel, opts }));
        return noFindings();
    }
    if (opts.warmContracts !== false)
        setImmediate(() => {
            void warmAstSlopModule().then((fn) => {
                if (typeof fn === "function") cachedAstSlopFn = fn;
            });
        });

    // Enable the bounded last-trees cache so syntax guard, AST slop, and readEdit share one parse.
    keepLastTrees();
    const absRoot = resolve(repoRoot),
        maxBytes = resolveAdvisoryMaxBytes(opts);
    const touchedLines = computeTouchedLinesFromChunks(chunks, diskLines);
    const graph = loadGraphForRepo(repoRoot, opts);
    const touched = resolveEditedSymbolsFromGraph(graph, rel, touchedLines),
        symNames = touched.map((n) => n.name);
    if (trackEdit) recordWorkingSetEdit(agyState, rel, symNames[0]);

    const astFindings = runPostEditSyntaxAndSlopGuard({
        repoRoot,
        editedFile,
        afterText,
        edit,
        touchedLines,
        graph,
        opts,
    });
    if (touchesBlockDelim) {
        const syntaxOnly = astFindings.filter((f) => f.rule === "syntax_error");
        const advisory = formatPostEditImpactAdvisory(rel, null, syntaxOnly, { maxBytes });
        return { ...noFindings(), advisory, astFindings: syntaxOnly };
    }

    const task = opts.contractTask;
    const beforeText = edit.beforeText && wholeTextBefore(agyState, absRoot, rel, edit.beforeText);
    const file = { absRoot, rel, beforeText, afterText };
    const change = readChange(absRoot, rel, beforeText, afterText);
    let contractBreaks = breaksInOtherFiles(file, change, agyState, task);
    let { staleFindings, isContract, hasRuntimeLinks } = graph
        ? findStale(file, graph, edit, agyState, task)
        : { staleFindings: [], isContract: false, hasRuntimeLinks: false };
    if (edit.sinceCommit && agyState) {
        const scope = `${absRoot}::${rel}`;
        contractBreaks = onlyNew(agyState, task, scope, contractBreaks, (b) => `${b.symbol}:${b.reason}`);
        staleFindings = onlyNew(agyState, task, scope, staleFindings, (f) => `${f.path}:${f.text}`);
    }
    const lspLine = collectPostEditLspAdvisory({
        repoRoot,
        absRoot,
        rel,
        afterText,
        agyState,
        touchedLines,
        graph,
        opts,
    });
    const coalescedQuiet = Boolean(
        opts.coalescedBurst &&
            opts.quietPostEditImpact &&
            !hasRuntimeLinks &&
            !astFindings.length &&
            !contractBreaks.length &&
            !staleFindings.length &&
            !lspLine,
    );
    const skipImpact = Boolean(
        coalescedQuiet ||
            (opts.quietPostEditImpact &&
                change &&
                !astFindings.length &&
                !contractBreaks.length &&
                !staleFindings.length &&
                !lspLine),
    );
    const isEditedCheck = editedInSession(agyState, opts.prefix);
    const linked =
        graph &&
        !coalescedQuiet &&
        findLinkedFiles({
            graph,
            root: repoRoot,
            rel,
            edit: change,
            touched,
            isContract,
            chunks,
            isEdited: isEditedCheck,
            skipImpact,
        });
    const impact = linked && isNewList(agyState, absRoot, rel, linked) ? linked : null;
    let siblingLine = null;
    if (graph && !coalescedQuiet && !isTestPath(rel)) {
        const siblingTargets =
            touched.length > 0
                ? touched
                : beforeText && afterText && beforeText !== afterText
                  ? resolveEditedSymbolsFromGraph(
                        graph,
                        rel,
                        (() => {
                            const { prefixLen, changedNew } = diffChunkLines(beforeText, afterText);
                            return Array.from({ length: Math.max(1, changedNew.length) }, (_, i) => prefixLen + 1 + i);
                        })(),
                    )
                  : [];
        if (siblingTargets.length > 0) {
            const siblings = findParallelSiblingImpls(graph, siblingTargets, {
                maxItems: 3,
                excludeFiles: isEditedCheck,
            });
            if (siblings.length > 0) {
                const sibKey = `sib::${absRoot}::${rel}::${siblings.map((s) => `${s.path}#${s.name}`).join(",")}`;
                if (!hasEmittedVerifyHint(agyState, sibKey)) {
                    const formatted = formatParallelSiblingsStrip(siblings, {
                        maxBytes: Math.min(180, maxBytes),
                        prefix: "[plexer] Siblings: ",
                    });
                    if (formatted) {
                        markEmittedVerifyHint(agyState, sibKey);
                        siblingLine = formatted;
                    }
                }
            }
        }
    }
    const editedSyms = impact?.symbols?.map((s) => s.name).filter(Boolean) ?? symNames;
    const radarLine = recordWorkingCapsuleAndConflicts({
        repoRoot,
        rel,
        editedSyms,
        contractBreaks,
        impact,
        graph,
        opts,
    });
    return {
        ...assemblePostEditAdvisory({
            absRoot,
            graph,
            agyState,
            rel,
            impact,
            astFindings,
            contractBreaks,
            staleFindings,
            lspLine,
            radarLine,
            siblingLine,
            maxBytes,
            quietImpact: Boolean(opts.quietPostEditImpact),
            verifiedEdit: Boolean(change),
        }),
        editedSyms,
        touchedLines,
    };
}

export function recordSessionEditedFiles(agyState, relFiles, prefix = "", repoRoot = "") {
    if (!agyState || typeof agyState !== "object" || !Array.isArray(relFiles) || !relFiles.length) return;
    const prev = Array.isArray(agyState.editedFilesInSession) ? agyState.editedFilesInSession : [];
    const next = [...prev];
    const promptPrev = Array.isArray(agyState.editedFilesInPrompt) ? agyState.editedFilesInPrompt : [];
    const promptNext = [...promptPrev];
    const seqMap =
        agyState.editedFileSeqInPrompt && typeof agyState.editedFileSeqInPrompt === "object"
            ? { ...agyState.editedFileSeqInPrompt }
            : {};
    const curEditSeq = Number(agyState.editSeq) || 0;
    const absRoot = repoRoot ? resolve(repoRoot) : "";
    for (const rel of relFiles) {
        if (!rel) continue;
        const entry = prefix ? `${prefix}${rel}` : rel;
        if (!next.includes(entry)) next.push(entry);
        const promptEntry = absRoot ? `${absRoot}::${normalizeRelFile(rel)}` : entry;
        if (!promptNext.includes(promptEntry)) promptNext.push(promptEntry);
        seqMap[promptEntry] = Math.max(curEditSeq, Number(seqMap[promptEntry]) || 0);
    }
    agyState.editedFilesInSession = next.slice(-64);
    agyState.editedFilesInPrompt = promptNext.slice(-64);
    agyState.editedFileSeqInPrompt = seqMap;
}

export function applyEditedFileGuard({
    agyState,
    repoRoot,
    absEdited,
    rel,
    prefix = "",
    toolArgs = null,
    opts = {},
    clearTrackers = false,
    recordSwarm = false,
}) {
    const promptTurn = Number(agyState?.promptTurnCount) || 0;
    const burst =
        opts.coalescedBurst !== undefined
            ? { coalescedBurst: Boolean(opts.coalescedBurst), skipStatsWrite: Boolean(opts.skipStatsWrite) }
            : recordEditBurst(repoRoot, { sessionId: opts.sessionId || opts.sid, promptTurn, now: opts.now });
    markEditMutationOnState(agyState);
    let advisory = null;
    if (rel) {
        recordSessionEditedFiles(agyState, [rel], prefix, repoRoot);
        const diskLines = readDiskLinesSafe(absEdited, repoRoot);
        const edit = resolveEdit({
            repoRoot,
            rel,
            afterText: diskLines?.join("\n") ?? "",
            chunks: extractEditChunks(toolArgs),
            originalText: opts.originalText,
            isNewFile: opts.isNewFile,
        });
        const key = `${prefix}${rel}`;
        invalidateSpansForEditChunks(agyState.seenSpans, key, edit.chunks, diskLines);
        clearTurn0SeenKey(agyState, rel, key);
        if (clearTrackers) {
            for (const mk of ["fileSliceCounts", "lastFileReadEnd"]) {
                delete agyState[mk]?.[rel];
                delete agyState[mk]?.[key];
            }
            clearReadWarnings(agyState, key);
            if (prefix) clearReadWarnings(agyState, rel);
        }
        advisory = analyzeEdit({
            repoRoot,
            editedFile: absEdited,
            rel,
            agyState,
            edit,
            opts: { ...opts, prefix, coalescedBurst: burst.coalescedBurst },
            diskLines,
            trackEdit: true,
        }).advisory;
    }
    if (!burst.skipStatsWrite) {
        recordFileEdit(repoRoot, absEdited, { skipBlast: true });
        markBurstStatsPatched(repoRoot, opts.sessionId || opts.sid, promptTurn);
    }
    if (recordSwarm && (opts.sessionId || opts.sid))
        checkSwarmEditCollision(opts.sessionId || opts.sid, repoRoot, absEdited, agyState, opts);
    notifyFileEditedAsync(opts.onFileEdited, repoRoot, absEdited, { coalescedBurst: burst.coalescedBurst });
    return advisory;
}

export function prepareAgyEditSnapshot(workspaceDirs, repoRoot, targetPath, agyState, opts = {}, toolArgs = null) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot) || !existsSync(contextDirFor(repoRoot)))
        return null;
    const loc = resolveRepoRel(repoRoot, targetPath);
    if (!loc) return null;
    const prefix = labelPrefixForRepo(workspaceDirs, repoRoot);
    const diskLines = readDiskLinesSafe(loc.absPath, repoRoot);
    const chunks = extractEditChunks(toolArgs);
    markEditMutationOnState(agyState);
    agyState.lastTouchedPath = loc.absPath;
    agyState.emittedBlastFiles = Array.isArray(agyState.emittedBlastFiles) ? agyState.emittedBlastFiles : [];
    recordSessionEditedFiles(agyState, [loc.rel], prefix, repoRoot);
    const key = `${prefix}${loc.rel}`;
    if (chunks.some((c) => c.replaceAll)) invalidateEditedSpans(agyState.seenSpans, key, 1);
    else invalidateSpansForEditChunks(agyState.seenSpans, key, chunks, diskLines);
    clearTurn0SeenKey(agyState, loc.rel, key);
    for (const mk of ["fileSliceCounts", "lastFileReadEnd"]) {
        delete agyState[mk]?.[loc.rel];
        delete agyState[mk]?.[key];
    }
    clearReadWarnings(agyState, key);
    if (prefix) clearReadWarnings(agyState, loc.rel);
    opts.onFileMutated?.(repoRoot, loc.absPath);
    const promptTurn = Number(agyState?.promptTurnCount) || 0;
    const burst = recordEditBurst(repoRoot, { sessionId: opts.sessionId || opts.sid, promptTurn, now: opts.now });
    return {
        repoRoot,
        absEdited: loc.absPath,
        rel: loc.rel,
        prefix,
        diskLines,
        chunks,
        burstCount: burst.count,
        coalescedBurst: burst.coalescedBurst,
        skipStatsWrite: burst.skipStatsWrite,
    };
}

const WORKER_STATE_WRITE_FIELDS = [
    "checkedTexts",
    "reportedSinceCommit",
    "unfinishedEdits",
    "pendingContractChecks",
    "pendingDriftChecks",
    "envLinesBefore",
    "textBeforeByFile",
    "emittedImpactKeys",
];

export function extractWorkerStateSlice(agyState) {
    const slice = {
        promptTurnCount: Number(agyState?.promptTurnCount) || 0,
        editedFilesInSession: Array.isArray(agyState?.editedFilesInSession) ? [...agyState.editedFilesInSession] : [],
        editedFilesInPrompt: Array.isArray(agyState?.editedFilesInPrompt) ? [...agyState.editedFilesInPrompt] : [],
        workingSet: agyState?.workingSet ? structuredClone(agyState.workingSet) : null,
    };
    for (const key of WORKER_STATE_WRITE_FIELDS) {
        if (agyState && Object.hasOwn(agyState, key) && agyState[key] !== undefined) {
            slice[key] = structuredClone(agyState[key]);
        }
    }
    return slice;
}

function resolveConcurrentBefore(prev, snap, snapAfter, combinedChunks) {
    if (typeof prev.beforeText === "string" && !prev.beforeSinceCommit && snap.chunks?.length) {
        const inc = resolveEdit({
            repoRoot: snap.repoRoot,
            rel: snap.rel,
            afterText: prev.beforeText,
            chunks: snap.chunks,
        });
        if (typeof inc.beforeText === "string" && !inc.sinceCommit) return inc;
    }
    const fwd = resolveEdit({ repoRoot: snap.repoRoot, rel: snap.rel, afterText: snapAfter, chunks: combinedChunks });
    if (typeof fwd.beforeText === "string" && !fwd.sinceCommit) return fwd;
    if (prev.chunks?.length && snap.chunks?.length) {
        const rev = resolveEdit({
            repoRoot: snap.repoRoot,
            rel: snap.rel,
            afterText: snapAfter,
            chunks: [...snap.chunks, ...prev.chunks],
        });
        if (typeof rev.beforeText === "string" && !rev.sinceCommit) return rev;
    }
    return fwd;
}

/** Coalesces queued same-file edit snapshots, preserving earliest `before` and latest disk state. */
export function coalesceEditSnapshots(snapshots) {
    if (!Array.isArray(snapshots) || snapshots.length <= 1) return Array.isArray(snapshots) ? snapshots : [];
    const inBurst = snapshots.length >= EDIT_BURST_THRESHOLD;
    const byKey = new Map();
    for (const snap of snapshots) {
        if (!snap?.repoRoot || !snap?.rel) continue;
        const key = `${resolve(snap.repoRoot)}\0${snap.rel}`;
        const prev = byKey.get(key);
        if (!prev) {
            byKey.set(key, inBurst && !snap.coalescedBurst ? { ...snap, coalescedBurst: true } : snap);
            continue;
        }
        const prevAfter = prev.diskLines?.join("\n") ?? "";
        const snapAfter = snap.diskLines?.join("\n") ?? "";
        const sourceDisk = prev.beforeSourceDisk ?? prevAfter;
        const combinedChunks = [...(prev.chunks ?? []), ...(snap.chunks ?? [])];
        const before =
            snapAfter === sourceDisk
                ? resolveConcurrentBefore(prev, snap, snapAfter, combinedChunks)
                : typeof prev.beforeText === "string"
                  ? { beforeText: prev.beforeText, exact: prev.beforeExact, sinceCommit: prev.beforeSinceCommit }
                  : resolveEdit({
                        repoRoot: prev.repoRoot,
                        rel: prev.rel,
                        afterText: prevAfter,
                        chunks: prev.chunks ?? [],
                    });
        const merged = {
            ...snap,
            ...(typeof before.beforeText === "string"
                ? {
                      beforeText: before.beforeText,
                      beforeExact: before.exact,
                      beforeSinceCommit: before.sinceCommit,
                      beforeSourceDisk: sourceDisk,
                  }
                : {}),
            chunks: combinedChunks,
            burstCount: Math.max(prev.burstCount ?? 1, snap.burstCount ?? 1),
            coalescedBurst: true,
            skipStatsWrite: Boolean(prev.skipStatsWrite && snap.skipStatsWrite),
            coalescedCount: (prev.coalescedCount ?? 1) + (snap.coalescedCount ?? 1),
        };
        byKey.delete(key);
        byKey.set(key, merged);
    }
    return [...byKey.values()];
}

function resolveEditForSnapshot(snapshot, opts = {}) {
    const afterText = snapshot.diskLines?.join("\n") ?? "";
    if (typeof snapshot.beforeText === "string") {
        return {
            chunks: snapshot.chunks ?? [],
            beforeText: snapshot.beforeText,
            exact: snapshot.beforeExact !== false,
            noOp: snapshot.beforeText === afterText,
            sinceCommit: Boolean(snapshot.beforeSinceCommit),
        };
    }
    return resolveEdit({
        repoRoot: snapshot.repoRoot,
        rel: snapshot.rel,
        afterText,
        chunks: snapshot.chunks ?? [],
        originalText: opts.originalText,
        isNewFile: opts.isNewFile,
    });
}

export function analyzeAgyEditSnapshotForWorker(snapshot, stateSlice, opts = {}) {
    const { repoRoot, absEdited, rel, prefix, diskLines, coalescedBurst = false } = snapshot;
    const edit = resolveEditForSnapshot(snapshot, opts);
    const res = analyzeEdit({
        repoRoot,
        editedFile: absEdited,
        rel,
        agyState: stateSlice,
        edit,
        opts: {
            ...opts,
            prefix,
            coalescedBurst,
            workingCapsule: null,
            lspPool: null,
            getGraph: typeof opts.getGraph === "function" ? opts.getGraph : undefined,
        },
        diskLines,
        trackEdit: true,
    });
    return {
        advisory: res.advisory ?? null,
        editedSyms: res.editedSyms ?? [],
        contractBreakMsgs: (res.contractBreaks ?? []).map((c) => `${c.symbol} ${c.reason}`),
        driftLinkTargets: (res.impact?.driftLinks ?? []).map((d) => d.target).filter(Boolean),
        touchedLines: res.touchedLines ?? [],
    };
}

function mergeWorkerStateDelta(agyState, stateDelta) {
    if (!stateDelta || typeof stateDelta !== "object") return;
    for (const key of WORKER_STATE_WRITE_FIELDS) {
        if (Object.hasOwn(stateDelta, key)) agyState[key] = stateDelta[key];
    }
    if (stateDelta.workingSet && typeof stateDelta.workingSet === "object") {
        const liveWs = agyState.workingSet && typeof agyState.workingSet === "object" ? agyState.workingSet : null;
        agyState.workingSet = {
            ...stateDelta.workingSet,
            ...(liveWs?.lastCheck && !stateDelta.workingSet.lastCheck ? { lastCheck: liveWs.lastCheck } : {}),
            ...(liveWs?.failedChecks && !stateDelta.workingSet.failedChecks
                ? { failedChecks: liveWs.failedChecks }
                : {}),
        };
    }
}

function recordWorkerCapsuleRadar(repoRoot, rel, res, opts) {
    if (!opts?.workingCapsule?.recordEdit) return null;
    try {
        opts.workingCapsule.recordEdit(repoRoot, {
            sessionId: opts.sessionId || null,
            relFile: rel,
            symbols: res.editedSyms ?? [],
            contractBreaks: res.contractBreakMsgs ?? [],
            driftLinks: res.driftLinkTargets ?? [],
        });
        if (!opts.sessionId) return null;
        const conflicts = opts.workingCapsule.detectSessionConflicts(repoRoot, {
            sessionId: opts.sessionId,
            relFile: rel,
            symbols: res.editedSyms ?? [],
            graph: opts.getWarmGraph?.(repoRoot) ?? null,
        });
        return opts.workingCapsule.formatConflictWarning(conflicts) || null;
    } catch {
        return null; /* non-fatal */
    }
}

export function applyAgyEditWorkerResults(snapshots, results, stateDelta, agyState, opts = {}) {
    mergeWorkerStateDelta(agyState, stateDelta);
    const sid = opts.sessionId || opts.sid;
    for (let i = 0; i < snapshots.length; i++) {
        const snap = snapshots[i];
        const res = results?.[i] ?? {};
        const { repoRoot, absEdited, rel, diskLines } = snap;
        const radarLine = recordWorkerCapsuleRadar(repoRoot, rel, res, opts);
        const lspLine = collectPostEditLspAdvisory({
            repoRoot,
            absRoot: resolve(repoRoot),
            rel,
            afterText: diskLines ? diskLines.join("\n") : "",
            agyState,
            touchedLines: res.touchedLines ?? [],
            graph: opts.getWarmGraph?.(repoRoot) ?? null,
            opts,
        });
        appendPendingAdvisory(agyState, res.advisory);
        appendPendingAdvisory(agyState, lspLine);
        appendPendingAdvisory(agyState, radarLine);
        if (!snap.skipStatsWrite) {
            recordFileEdit(repoRoot, absEdited, { skipBlast: true });
            markBurstStatsPatched(repoRoot, sid, Number(agyState?.promptTurnCount) || 0);
        }
        if (sid) checkSwarmEditCollision(sid, repoRoot, absEdited, agyState, opts);
        notifyFileEditedAsync(opts.onFileEdited, repoRoot, absEdited, { coalescedBurst: Boolean(snap.coalescedBurst) });
    }
}

export function completeAgyEditSnapshot(snapshot, agyState, opts = {}) {
    const { repoRoot, absEdited, rel, prefix, diskLines, coalescedBurst = false, skipStatsWrite = false } = snapshot;
    const edit = resolveEditForSnapshot(snapshot, opts);
    const advisory = analyzeEdit({
        repoRoot,
        editedFile: absEdited,
        rel,
        agyState,
        edit,
        opts: { ...opts, prefix, coalescedBurst },
        diskLines,
        trackEdit: true,
    }).advisory;
    appendPendingAdvisory(agyState, advisory);
    if (!skipStatsWrite) {
        recordFileEdit(repoRoot, absEdited, { skipBlast: true });
        markBurstStatsPatched(repoRoot, opts.sessionId || opts.sid, Number(agyState?.promptTurnCount) || 0);
    }
    if (opts.sessionId || opts.sid)
        checkSwarmEditCollision(opts.sessionId || opts.sid, repoRoot, absEdited, agyState, opts);
    notifyFileEditedAsync(opts.onFileEdited, repoRoot, absEdited, { coalescedBurst });
    return advisory;
}

export function recordEditBlastForAgy(workspaceDirs, repoRoot, targetPath, agyState, opts = {}, toolArgs = null) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot) || !existsSync(contextDirFor(repoRoot)))
        return;
    const loc = resolveRepoRel(repoRoot, targetPath);
    if (!loc) return;
    agyState.lastTouchedPath = loc.absPath;
    agyState.emittedBlastFiles = Array.isArray(agyState.emittedBlastFiles) ? agyState.emittedBlastFiles : [];
    appendPendingAdvisory(
        agyState,
        applyEditedFileGuard({
            agyState,
            repoRoot,
            absEdited: loc.absPath,
            rel: loc.rel,
            prefix: labelPrefixForRepo(workspaceDirs, repoRoot),
            toolArgs,
            opts,
            clearTrackers: true,
            recordSwarm: true,
        }),
    );
}

export function clearFailedEditSpans(agyState, repoRoot, targetPath, prefix = "", clearBlockedKeys = false) {
    const loc =
        repoRoot && targetPath && !isIgnoredTouchedPath(targetPath, repoRoot)
            ? resolveRepoRel(repoRoot, targetPath)
            : null;
    if (!loc) return;
    invalidateEditedSpans(agyState.seenSpans, `${prefix}${loc.rel}`, 1);
    if (prefix) invalidateEditedSpans(agyState.seenSpans, loc.rel, 1);
    clearTurn0SeenKey(agyState, loc.rel, `${prefix}${loc.rel}`);
    if (clearBlockedKeys) {
        clearReadWarnings(agyState, loc.rel);
        if (prefix) clearReadWarnings(agyState, prefix + loc.rel);
    }
}
