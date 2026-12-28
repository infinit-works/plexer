/** Extracts the files of a repository that changed since the last build, with several processes when there are many. */
import { fork } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { contentHash } from "../util/id.js";
import { compareUtf16, pathUnderPrefix } from "../util/paths.js";
import { readSourceFileCached as readSourceFile } from "../util/read-cache.js";
import { hasAstCasDir, isAstCasEnabled, shareExtraction } from "./ast-cas.js";
import { AGAIN, extractFromDisk } from "./extract-any.js";
import { warmGrammars } from "./grammars.js";
import { extractorStamp } from "./extractor-stamp.js";
import { languageLabelOf } from "../util/languages.js";

const WORKER = fileURLToPath(new URL("./extract-worker.js", import.meta.url));
const MIN_FILES_FOR_WORKERS = 64;
const MIN_FILES_PER_WORKER = 32;
const MIN_BYTES_FOR_WORKERS = 512 * 1024;
const MIN_BYTES_PER_WORKER = 256 * 1024;
const MIN_OTHER_BYTES_FOR_BYTE_SPLIT = 128 * 1024;
const MAX_WORKERS = 4;
/** A worker with less source than this is done before the machine code that V8 optimizes for the parsers pays. */
const MIN_BYTES_TO_OPTIMIZE = 1024 * 1024;
const MAX_STDERR = 16 * 1024;

export function workerCount(items) {
    const files = Array.isArray(items) ? items.length : Number(items) || 0;
    if (files < 2 || process.env.PLEXER_NO_WORKERS === "1") return 0;
    let totalBytes = 0;
    let maxSize = 0;
    if (Array.isArray(items)) {
        for (const item of items) {
            const sz = Number(item?.size) || 0;
            totalBytes += sz;
            if (sz > maxSize) maxSize = sz;
        }
    }
    const byFiles = files >= MIN_FILES_FOR_WORKERS;
    const byBytes = totalBytes >= MIN_BYTES_FOR_WORKERS && totalBytes - maxSize >= MIN_OTHER_BYTES_FOR_BYTE_SPLIT;
    if (!byFiles && !byBytes) return 0;
    const wanted = Number.parseInt(process.env.PLEXER_WORKERS ?? "", 10);
    const workLimit = Math.min(
        files,
        Math.max(
            byFiles ? Math.floor(files / MIN_FILES_PER_WORKER) : 0,
            byBytes ? Math.floor(totalBytes / MIN_BYTES_PER_WORKER) : 0,
        ),
    );
    return Math.min(
        wanted >= 1 ? wanted : MAX_WORKERS,
        wanted >= 1 ? Infinity : Math.max(1, availableParallelism() - 1),
        workLimit,
    );
}

/**
 * Byte-weighted LPT (largest-first greedy bin packing) across workers to prevent giant-file straggler tails.
 * Ties in bin byte load prefer a bin that already holds the item's language to minimize duplicate grammar loads.
 */
export function splitExtractionItems(items, count) {
    const sorted = items.toSorted(
        (a, b) =>
            (Number(b.size) || 0) - (Number(a.size) || 0) ||
            compareUtf16(languageLabelOf(a.rel) ?? "", languageLabelOf(b.rel) ?? "") ||
            compareUtf16(a.rel, b.rel),
    );
    const bins = Array.from({ length: count }, () => ({ items: [], bytes: 0, langs: new Set() }));
    for (const item of sorted) {
        const lang = languageLabelOf(item.rel) ?? "";
        let best = bins[0];
        for (let i = 1; i < bins.length; i++) {
            const cand = bins[i];
            if (
                cand.bytes < best.bytes ||
                (cand.bytes === best.bytes && lang && cand.langs.has(lang) && !best.langs.has(lang))
            ) {
                best = cand;
            }
        }
        best.items.push(item);
        best.bytes += Number(item.size) || 0;
        if (lang) best.langs.add(lang);
    }
    return bins.map((bin) => bin.items).filter((part) => part.length > 0);
}

function startWorker(items, options, children) {
    // Without NODE_TEST_CONTEXT, or a worker under `node --test` would write test results.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const isShort = items.reduce((sum, { size }) => sum + size, 0) < MIN_BYTES_TO_OPTIMIZE;
    const child = fork(WORKER, [], {
        execArgv: ["--v8-pool-size=2", "--max-semi-space-size=4", ...(isShort ? ["--liftoff-only"] : [])],
        serialization: "advanced",
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env,
    });
    let stderr = "";
    children.push(child);
    return new Promise((resolve, reject) => {
        child.stderr.on("data", (text) => {
            stderr = `${stderr}${text}`.slice(0, MAX_STDERR);
        });
        child.once("message", ({ results, fatal }) => {
            // It still writes for other checkouts.
            for (const handle of [child, child.channel, child.stderr]) handle?.unref();
            if (fatal) reject(new Error(fatal));
            else resolve(results);
        });
        child.once("error", reject);
        child.once("close", (code) =>
            reject(new Error(`extract-worker closed with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`)),
        );
        child.send({ items, options });
    });
}

async function extractHere(items, options) {
    await warmGrammars(
        items.map(({ rel }) => rel),
        items.some(({ isLuau }) => isLuau),
    );
    const results = items.map((item) => extractFromDisk(item, options));
    shareExtraction(items, results, options);
    return results;
}

/** The results in the order of the files. `meanwhile` runs while other processes work. */
async function extractAll(items, options, meanwhile) {
    const count = workerCount(items);
    if (count < 2) return extractHere(items, options);
    const children = [];
    try {
        const running = Promise.all(
            splitExtractionItems(items, count).map((part) =>
                startWorker(part, options, children).catch(() => extractHere(part, options)),
            ),
        );
        running.catch(() => {}); // Reported below, after `meanwhile`.
        meanwhile?.();
        const byPath = new Map((await running).flat().map((result) => [result.rel, result]));
        return items.map(({ rel }) => byPath.get(rel));
    } catch (error) {
        for (const child of children) child.kill();
        throw error;
    }
}

/**
 * `known` has `{ size, mtimeMs, hash }` for each file of the last build, by path, if there is one. Only the other files
 * are extracted, and what is in `entries`, `nodes` and `rawEdges` is theirs. `clean` are the paths of the files that
 * are still the same.
 *
 *   trustStat     whether a file with the same size and time is the same
 *   changed       the paths that can have changed, if that is known. The others count as the same.
 *   isLuau        whether `.lua` files are Luau, as a function of the path, and with `luauChanged` whether that is new
 */
export async function extractSourceFiles(files, known, opts = {}) {
    const {
            reuse = true,
            changed,
            countWords,
            computeShingles,
            preEncodeRawEdges,
            isLuau,
            luauChanged,
            meanwhile,
        } = opts,
        trustStat = (opts.trustStat ?? true) && process.env.PLEXER_REFRESH !== "hash";
    const stamp = isAstCasEnabled() ? (opts.casStamp ?? extractorStamp()) : null,
        options = {
            readStamp: reuse && hasAstCasDir() ? stamp : null,
            writeStamp: stamp,
            countWords,
            computeShingles,
            preEncodeRawEdges,
        };
    const clean = new Set(),
        statUpdates = [],
        items = [];
    for (const { rel, abs, size, mtimeMs } of files) {
        const before = known?.get(rel),
            isLua = /\.lua$/i.test(rel);
        if (before?.hash && !(isLua && luauChanged)) {
            const isUntouched =
                trustStat &&
                (changed
                    ? !changed.has(rel)
                    : before.size === size && before.mtimeMs === mtimeMs && !before.hash.startsWith(AGAIN));
            if (isUntouched || contentOf(abs) === before.hash) {
                clean.add(rel);
                if (!isUntouched) statUpdates.push({ rel, size, mtimeMs, hash: before.hash });
                continue;
            }
        }
        items.push({ rel, abs, size, mtimeMs, isLuau: isLua && Boolean(isLuau?.(rel)), before: before?.hash });
    }
    const results = items.length ? await extractAll(items, options, meanwhile) : [];
    const entries = {},
        nodes = [],
        rawEdges = [],
        errors = [],
        words = countWords ? new Map() : undefined,
        shingles = computeShingles ? new Map() : undefined;
    for (const { rel, error, warning, isShared, words: found, shingles: foundShingles, ...entry } of results) {
        entries[rel] = entry;
        for (const node of entry.nodes) nodes.push(node);
        for (const edge of entry.rawEdges) rawEdges.push(edge);
        if (error ?? warning) errors.push(error ?? warning);
        if (found) words.set(rel, found);
        if (foundShingles) shingles.set(rel, foundShingles);
    }
    return {
        nodes,
        rawEdges,
        entries,
        errors,
        words,
        shingles,
        clean,
        statUpdates,
        shared: results.filter(({ isShared }) => isShared).length,
    };
}

function contentOf(abs) {
    try {
        const source = readSourceFile(abs);
        return source === null ? null : contentHash(source);
    } catch {
        return null;
    }
}

/** Whether `.lua` files of a Rojo project are Luau, as a function of the path, and a key for what that depends on. */
export function luauMode({ hasRojoProject = false, rojoMountPrefixes = [] } = {}) {
    return {
        isLuau: (rel) => hasRojoProject || rojoMountPrefixes.some((prefix) => pathUnderPrefix(rel, prefix)),
        key: `${hasRojoProject ? "1" : "0"}:${rojoMountPrefixes.toSorted().join("\0")}`,
    };
}
