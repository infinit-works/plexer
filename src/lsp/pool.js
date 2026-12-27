/**
 * Lazy Auto-Detect Warm LSP Pool with LRU Eviction, Idle Reap & CLI Fallback (`src/lsp/pool.js`).
 * Zero external dependencies. Designed for <50ms warm diagnostics and zero-blocking PostToolUse.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { lruMapSet, tryRealpath } from "../util/fs.js";
import { MAX_SOURCE_READ_BYTES, isOutsideRelativePath, isSensitivePath, resolveSafeRepoFile } from "../util/spans.js";
import {
    buildLspChildEnv,
    canonicalUriKey,
    createJsonRpcLspClient,
    filePathToUri,
    killChildProcessTree,
} from "./jsonrpc-client.js";
import { detectRepoLspTargets, languageIdForFile, normalizeDiagnosticFile, parseCliDiagnostics } from "./registry.js";

const DEFAULT_MAX_SERVERS = 2;
const DEFAULT_IDLE_MS = 5 * 60_000;
const MAX_CLI_OUTPUT_BYTES = 16 * 1024 * 1024;
const BOOT_FAIL_BACKOFF_MS = 30_000;
const MAX_DOC_STATE_ENTRIES = 256;

const hashDocText = (text) => createHash("sha256").update(text).digest("hex");

const unrefTimer = (t) => {
    if (typeof t?.unref === "function") t.unref();
    return t;
};

function canonicalizeRoot(absRoot) {
    if (!absRoot) return "";
    const resolved = resolve(String(absRoot));
    try {
        return realpathSync(resolved);
    } catch {
        return resolved;
    }
}

function normalizeRelPath(canonicalRoot, filePath) {
    if (!filePath || typeof filePath !== "string" || !canonicalRoot) return null;
    const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(canonicalRoot, filePath);
    const lexRel = relative(canonicalRoot, abs).replace(/\\/g, "/");
    if (isOutsideRelativePath(lexRel) || isSensitivePath(lexRel)) return null;
    const realAbs = tryRealpath(abs) ?? abs;
    const realRel = relative(canonicalRoot, realAbs).replace(/\\/g, "/");
    if (isOutsideRelativePath(realRel) || isSensitivePath(realRel)) return null;
    return { absFile: realAbs, relFile: realRel.replace(/^\.\//, "") };
}

const sameRelPath = (a, b) =>
    process.platform === "win32" ? String(a || "").toLowerCase() === String(b || "").toLowerCase() : a === b;

function relativizeDiagnostics(diagnostics, canonicalRoot) {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) return [];
    return diagnostics.map((d) => ({
        file: normalizeDiagnosticFile(d.file || d.uri || "", canonicalRoot),
        line: d.line,
        col: d.col,
        endLine: d.endLine ?? d.line,
        severity: d.severity,
        code: d.code ?? null,
        message: d.message,
        source: d.source,
    }));
}

function relativizeLocations(locations, canonicalRoot) {
    if (!Array.isArray(locations) || locations.length === 0) return [];
    const seen = new Set();
    const out = [];
    for (const loc of locations) {
        const file = normalizeDiagnosticFile(loc.file || loc.uri || "", canonicalRoot);
        const key = `${file}:${loc.line}:${loc.col}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            file,
            line: loc.line,
            col: loc.col,
            endLine: loc.endLine ?? loc.line,
            endCol: loc.endCol ?? loc.col,
        });
    }
    return out;
}

function runCliProcess(bin, args, { cwd, env = process.env, timeoutMs = 15_000 } = {}) {
    return new Promise((res) => {
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let settled = false;
        let timedOut = false;

        const useDetachedGroup = process.platform !== "win32";
        const childEnv = buildLspChildEnv(bin, env);
        let child;
        try {
            child = spawn(bin, args, {
                cwd,
                env: childEnv,
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
                detached: useDetachedGroup,
            });
        } catch (err) {
            res({ exitCode: -1, stdout: "", stderr: String(err?.message || err), timedOut: false, error: err });
            return;
        }

        const onParentExit = () => {
            killChildProcessTree(child, "SIGKILL", { detached: useDetachedGroup });
        };
        process.once("exit", onParentExit);

        let killTimer = null;
        const timer = unrefTimer(
            setTimeout(
                () => {
                    timedOut = true;
                    killChildProcessTree(child, "SIGTERM", { detached: useDetachedGroup });
                    killTimer = unrefTimer(
                        setTimeout(() => {
                            killChildProcessTree(child, "SIGKILL", { detached: useDetachedGroup });
                        }, 300),
                    );
                },
                Math.max(100, timeoutMs),
            ),
        );

        const finish = (exitCode, error = null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            process.off("exit", onParentExit);
            if (useDetachedGroup) {
                killChildProcessTree(child, "SIGKILL", { detached: true, groupOnly: true });
            }
            try {
                child.stdout?.destroy();
            } catch {
                /* ignore */
            }
            try {
                child.stderr?.destroy();
            } catch {
                /* ignore */
            }
            const stdout = stdoutChunks.length > 0 ? Buffer.concat(stdoutChunks).toString("utf8") : "";
            const stderr = stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString("utf8") : "";
            res({ exitCode, stdout, stderr, timedOut, truncated: stdoutTruncated || stderrTruncated, error });
        };

        child.stdout?.on("data", (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stdoutBytes + buf.length > MAX_CLI_OUTPUT_BYTES) {
                stdoutTruncated = true;
                return;
            }
            stdoutBytes += buf.length;
            stdoutChunks.push(buf);
        });

        child.stderr?.on("data", (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stderrBytes + buf.length > MAX_CLI_OUTPUT_BYTES) {
                stderrTruncated = true;
                return;
            }
            stderrBytes += buf.length;
            stderrChunks.push(buf);
        });

        child.once("error", (err) => finish(-1, err));
        child.once("close", (code) => finish(code ?? 0, null));
    });
}

function raceWithTimeout(promise, timeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
    let timer = null;
    return Promise.race([
        promise.finally(() => {
            if (timer) clearTimeout(timer);
        }),
        new Promise((res) => {
            timer = setTimeout(() => res(null), timeoutMs);
        }),
    ]);
}

/**
 * Create a bounded, lazy auto-detecting warm LSP server pool.
 */
export function createLspPool({
    maxServers = DEFAULT_MAX_SERVERS,
    idleMs = DEFAULT_IDLE_MS,
    specsOverride = null,
} = {}) {
    const serverLimit = Math.max(1, Number.isFinite(maxServers) ? Math.floor(maxServers) : DEFAULT_MAX_SERVERS);
    const idleTimeoutMs = Number.isFinite(idleMs) ? Math.max(0, idleMs) : DEFAULT_IDLE_MS;

    // Insertion order = LRU order (oldest first, most recently used last)
    const entries = new Map(); // `${canonicalRoot}::${langId}` -> entry
    const pendingShutdowns = new Set();
    const failedBoots = new Map(); // `${canonicalRoot}::${langId}` -> timestampMs
    let shuttingDownAll = false;

    function detectTargets(canonicalRoot, filePath = null) {
        if (specsOverride) {
            return detectRepoLspTargets(canonicalRoot, {
                filePath,
                extraSpecs: specsOverride,
                replaceSpecs: true,
            });
        }
        return detectRepoLspTargets(canonicalRoot, { filePath });
    }

    function trackShutdown(promise) {
        if (!promise) return;
        const wrapped = Promise.resolve(promise)
            .catch(() => null)
            .finally(() => {
                pendingShutdowns.delete(wrapped);
            });
        pendingShutdowns.add(wrapped);
    }

    function clearIdleTimer(entry) {
        if (entry?.idleTimer) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = null;
        }
    }

    function removeAndShutdownEntry(key, expectedEntry = null) {
        const entry = entries.get(key);
        if (!entry) return null;
        if (expectedEntry && entry !== expectedEntry) return null;
        entries.delete(key);
        clearIdleTimer(entry);
        entry.status = "closed";
        const p = entry.client.shutdown();
        trackShutdown(p);
        return p;
    }

    function scheduleIdleReap(entry) {
        clearIdleTimer(entry);
        if (idleTimeoutMs <= 0 || !Number.isFinite(idleTimeoutMs)) return;
        entry.idleTimer = unrefTimer(
            setTimeout(() => {
                removeAndShutdownEntry(entry.key, entry);
            }, idleTimeoutMs),
        );
    }

    function touchEntry(entry) {
        if (!entry || entries.get(entry.key) !== entry) return;
        entry.lastUsedAt = Date.now();
        // Move to end of Map (MRU)
        entries.delete(entry.key);
        entries.set(entry.key, entry);
        if (entry.status === "ready") scheduleIdleReap(entry);
    }

    function evictLruIfNeeded(reserveSlots = 1) {
        const targetSize = Math.max(0, serverLimit - reserveSlots);
        while (entries.size > targetSize) {
            const oldestKey = entries.keys().next().value;
            if (!oldestKey) break;
            removeAndShutdownEntry(oldestKey);
        }
    }

    function findWarmEntryForFile(canonicalRoot, relFile = null, langId = null) {
        const ext = relFile ? extname(String(relFile)).toLowerCase() : null;
        let matched = null;
        for (const entry of entries.values()) {
            if (entry.root !== canonicalRoot || entry.status !== "ready" || entry.client.exited) continue;
            if (langId && entry.langId !== langId) continue;
            if (!ext) {
                matched = entry;
                break;
            }
            if (!entry.extensions || entry.extensions.length === 0 || entry.extensions.includes(ext)) {
                matched = entry;
                break;
            }
        }
        return matched;
    }

    function findEntryForRootAndFile(canonicalRoot, relFile) {
        const ext = relFile ? extname(String(relFile)).toLowerCase() : null;
        for (const entry of entries.values()) {
            if (entry.root !== canonicalRoot) continue;
            if (!ext || !entry.extensions || entry.extensions.length === 0 || entry.extensions.includes(ext)) {
                return entry;
            }
        }
        return null;
    }

    function findEntryByClient(client) {
        if (!client) return null;
        for (const entry of entries.values()) {
            if (entry.client === client) return entry;
        }
        return null;
    }

    function syncEntryDocument(entry, absFile, text, languageId) {
        const content = String(text ?? "");
        const hash = hashDocText(content);
        const docKey = canonicalUriKey(filePathToUri(absFile));
        if (entry?.docState) {
            const prev = entry.docState.get(docKey);
            if (prev && prev.hash === hash && entry.client.hasDocument(absFile)) {
                return { uri: prev.uri, version: prev.version, opened: false, unchanged: true };
            }
        }
        const res = entry.client.openOrUpdateDocument(absFile, content, languageId);
        if (entry?.docState)
            lruMapSet(entry.docState, docKey, { hash, version: res.version, uri: res.uri }, MAX_DOC_STATE_ENTRIES);
        return { ...res, unchanged: Boolean(res.unchanged) };
    }

    function startEntry(canonicalRoot, target, { initTimeoutMs = 10_000 } = {}) {
        const key = `${canonicalRoot}::${target.id}`;
        evictLruIfNeeded(1);

        let entry;
        const client = createJsonRpcLspClient({
            bin: target.lspCmd.bin,
            args: target.lspCmd.args,
            cwd: canonicalRoot,
            langId: target.id,
            onExit: () => {
                if (entry && entries.get(key) === entry) {
                    entries.delete(key);
                    clearIdleTimer(entry);
                    entry.status = "closed";
                }
            },
        });

        const now = Date.now();
        entry = {
            key,
            root: canonicalRoot,
            langId: target.id,
            configFile: target.configFile,
            extensions: target.extensions || [],
            client,
            status: "starting",
            startedAt: now,
            lastUsedAt: now,
            idleTimer: null,
            pendingDocs: new Map(), // absFile -> { absFile, text, languageId }
            docState: new Map(), // absFile -> { text, version, uri }
            bootPromise: null,
        };

        entries.set(key, entry);

        const boundedInitMs = Math.max(500, Math.min(Number(initTimeoutMs) || 10_000, 15_000));
        entry.bootPromise = (async () => {
            try {
                await client.initialize(canonicalRoot, { timeoutMs: boundedInitMs });
                if (shuttingDownAll || entries.get(key) !== entry || client.exited) {
                    const p = client.shutdown();
                    trackShutdown(p);
                    return null;
                }
                entry.status = "ready";
                touchEntry(entry);

                // Flush any edits queued during cold boot
                if (entry.pendingDocs.size > 0) {
                    const queued = [...entry.pendingDocs.values()];
                    entry.pendingDocs.clear();
                    for (const doc of queued) {
                        syncEntryDocument(entry, doc.absFile, doc.text, doc.languageId);
                        if (doc.save) client.saveDocument(doc.absFile, doc.text);
                    }
                }
                failedBoots.delete(key);
                return client;
            } catch {
                failedBoots.set(key, Date.now());
                removeAndShutdownEntry(key, entry);
                return null;
            }
        })();

        // Prevent unhandled rejection if caller runs with waitReady=false
        entry.bootPromise.catch(() => null);
        return entry;
    }

    /**
     * Ensure an LSP server is warming or warm for `absRoot` + `relFile`.
     * Never blocks when `waitReady = false` (returns `null` while cold booting).
     */
    async function ensureWarmAsync(absRoot, relFile = null, { waitReady = false, initTimeoutMs } = {}) {
        if (shuttingDownAll || !absRoot) return null;
        const canonicalRoot = canonicalizeRoot(absRoot);
        if (!existsSync(canonicalRoot)) return null;

        // Fast path: already warm or starting for this root + file extension
        const existingByExt = findEntryForRootAndFile(canonicalRoot, relFile);
        if (existingByExt) {
            touchEntry(existingByExt);
            if (existingByExt.status === "ready") return existingByExt.client;
            if (!waitReady) return null;
            return await existingByExt.bootPromise;
        }

        const targets = detectTargets(canonicalRoot, relFile);
        const target = targets.find((t) => t.lspCmd != null);
        if (!target) return null;

        const key = `${canonicalRoot}::${target.id}`;
        const lastFailAt = failedBoots.get(key);
        if (lastFailAt && Date.now() - lastFailAt < BOOT_FAIL_BACKOFF_MS) return null;
        const existing = entries.get(key);
        if (existing) {
            touchEntry(existing);
            if (existing.status === "ready") return existing.client;
            if (!waitReady) return null;
            return await existing.bootPromise;
        }

        const entry = startEntry(canonicalRoot, target, { initTimeoutMs });
        if (!waitReady) return null;
        return await entry.bootPromise;
    }

    /**
     * Push `didOpen`/`didChange` to a warm server, or kick off non-blocking background warm
     * and queue the document for immediate delivery once ready.
     */
    function notifyFileChanged(absRoot, relFile, text = null, { save = false } = {}) {
        if (shuttingDownAll || !absRoot || !relFile) {
            return { warm: false, langId: null, queued: false };
        }
        const canonicalRoot = canonicalizeRoot(absRoot);
        const norm = normalizeRelPath(canonicalRoot, relFile);
        if (!norm) return { warm: false, langId: null, queued: false };

        let content = text;
        if (content == null) {
            const safe = resolveSafeRepoFile(canonicalRoot, canonicalRoot, norm.relFile, {
                allowDot: true,
                maxBytes: MAX_SOURCE_READ_BYTES,
            });
            if (!safe) return { warm: false, langId: null, queued: false };
            try {
                content = readFileSync(safe.realFile, "utf8");
            } catch {
                return { warm: false, langId: null, queued: false };
            }
        }

        // Fast path: check existing entry for this root + extension
        let entry = findEntryForRootAndFile(canonicalRoot, norm.relFile);
        if (!entry) {
            const targets = detectTargets(canonicalRoot, norm.relFile);
            const target = targets.find((t) => t.lspCmd != null && !t.skipAutoPostEdit);
            if (!target) {
                return { warm: false, langId: null, queued: false };
            }
            const key = `${canonicalRoot}::${target.id}`;
            const lastFailAt = failedBoots.get(key);
            if (lastFailAt && Date.now() - lastFailAt < BOOT_FAIL_BACKOFF_MS) {
                return { warm: false, langId: target.id, queued: false };
            }
            entry = entries.get(key) || startEntry(canonicalRoot, target);
        }

        touchEntry(entry);
        const langId = languageIdForFile(norm.absFile, entry.langId);

        if (entry.status === "ready") {
            const res = syncEntryDocument(entry, norm.absFile, content, langId);
            if (save) entry.client.saveDocument(norm.absFile, content);
            return {
                warm: true,
                langId: entry.langId,
                version: res.version,
                uri: res.uri,
                unchanged: Boolean(res.unchanged),
                queued: false,
            };
        }

        // Server is still booting: queue latest content without blocking
        const docKey = canonicalUriKey(filePathToUri(norm.absFile));
        const prevPending = entry.pendingDocs.get(docKey);
        entry.pendingDocs.set(docKey, {
            absFile: norm.absFile,
            text: String(content),
            languageId: langId,
            save: Boolean(save || prevPending?.save),
        });
        return {
            warm: false,
            langId: entry.langId,
            queued: true,
        };
    }

    /**
     * Instant (<1ms) non-blocking read of cached diagnostics from warm server(s).
     */
    function getCachedDiagnostics(absRoot, relFile = null) {
        if (!absRoot) return { warm: false, langId: null, diagnostics: [] };
        const canonicalRoot = canonicalizeRoot(absRoot);

        if (relFile) {
            const norm = normalizeRelPath(canonicalRoot, relFile);
            if (!norm) return { warm: false, langId: null, diagnostics: [] };
            const entry = findWarmEntryForFile(canonicalRoot, norm.relFile);
            if (!entry) return { warm: false, langId: null, diagnostics: [] };
            touchEntry(entry);
            const rec = entry.client.getDiagnostics(norm.absFile);
            return {
                warm: true,
                langId: entry.langId,
                diagnostics: rec ? relativizeDiagnostics(rec.diagnostics, canonicalRoot) : [],
                updatedAt: rec?.updatedAt ?? 0,
                version: rec?.version ?? null,
                seq: rec?.seq ?? 0,
            };
        }

        const matchedEntries = [];
        for (const entry of entries.values()) {
            if (entry.root === canonicalRoot && entry.status === "ready") {
                matchedEntries.push(entry);
            }
        }
        if (matchedEntries.length === 0) {
            return { warm: false, langId: null, diagnostics: [] };
        }

        const all = [];
        for (const entry of matchedEntries) {
            touchEntry(entry);
            const diags = entry.client.getDiagnostics(null);
            for (const d of relativizeDiagnostics(diags, canonicalRoot)) all.push(d);
        }
        return {
            warm: true,
            langId:
                matchedEntries.length === 1 ? matchedEntries[0].langId : matchedEntries.map((e) => e.langId).join(","),
            diagnostics: all,
        };
    }

    /**
     * Query type-resolved references & implementations from a warm LSP server.
     * Returns `null` immediately without blocking when cold.
     * `line1` is 1-based; `col0` is 0-based.
     */
    async function queryTypeEdges(absRoot, relFile, line1, col0 = 0, { timeoutMs = 600 } = {}) {
        if (shuttingDownAll || !absRoot || !relFile) return null;
        const canonicalRoot = canonicalizeRoot(absRoot);
        const norm = normalizeRelPath(canonicalRoot, relFile);
        if (!norm) return null;
        const entry = findWarmEntryForFile(canonicalRoot, norm.relFile);
        if (!entry) return null;

        touchEntry(entry);
        const line0 = Math.max(0, (Number(line1) || 1) - 1);
        const char0 = Math.max(0, Number(col0) || 0);

        // Ensure the document is known to the LSP server if it exists on disk
        if (!entry.client.hasDocument(norm.absFile)) {
            const safe = resolveSafeRepoFile(canonicalRoot, canonicalRoot, norm.relFile, {
                allowDot: true,
                maxBytes: MAX_SOURCE_READ_BYTES,
            });
            if (safe) {
                try {
                    const text = readFileSync(safe.realFile, "utf8");
                    syncEntryDocument(entry, norm.absFile, text, languageIdForFile(norm.absFile, entry.langId));
                } catch {
                    /* proceed with query */
                }
            }
        }

        const caps = entry.client.capabilities || {};
        const canRefs = caps.referencesProvider !== false;
        const canImpls = caps.implementationProvider !== false;
        const [refsRes, implsRes] = await Promise.allSettled([
            canRefs ? entry.client.references(norm.absFile, line0, char0, { timeoutMs }) : Promise.resolve([]),
            canImpls ? entry.client.implementation(norm.absFile, line0, char0, { timeoutMs }) : Promise.resolve([]),
        ]);
        if (canRefs && refsRes.status === "rejected" && canImpls && implsRes.status === "rejected") {
            return null;
        }

        const references = refsRes.status === "fulfilled" ? relativizeLocations(refsRes.value, canonicalRoot) : [];
        const implementations =
            implsRes.status === "fulfilled" ? relativizeLocations(implsRes.value, canonicalRoot) : [];

        return {
            langId: entry.langId,
            references,
            implementations,
        };
    }

    /**
     * Run diagnostics for `absRoot` (optionally scoped to `file`).
     * Uses warm LSP (waiting up to 1.5s if ready or starting when `preferLsp = true`),
     * automatically falling back to `cliCmd` (`parseCliDiagnostics`) if no LSP is installed or LSP fails.
     */
    async function runDiagnostics(absRoot, { file = null, preferLsp = true, timeoutMs = 15_000 } = {}) {
        const startedAt = Date.now();
        if (!absRoot) {
            return { ok: true, source: "none", langId: null, diagnostics: [], warm: false, elapsedMs: 0 };
        }
        const canonicalRoot = canonicalizeRoot(absRoot);
        const normFile = file ? normalizeRelPath(canonicalRoot, file) : null;
        if (file && !normFile) {
            return {
                ok: false,
                source: "none",
                langId: null,
                diagnostics: [],
                warm: false,
                error: "Path is outside repository root or sensitive",
                elapsedMs: Date.now() - startedAt,
            };
        }
        const targets = detectTargets(canonicalRoot, file);
        if (targets.length === 0) {
            return {
                ok: true,
                source: "none",
                langId: null,
                diagnostics: [],
                warm: false,
                elapsedMs: Date.now() - startedAt,
            };
        }
        const hasCliFallback = targets.some((t) => t.cliCmd != null);

        // 1. Try warm or fast-starting LSP first when preferred.
        // For repo-wide diagnostics (`!normFile`), run full workspace CLI fallback when available
        // rather than returning only previously opened files from LSP cache.
        if (preferLsp && (normFile || !hasCliFallback)) {
            const lspTarget = targets.find((t) => t.lspCmd != null);
            if (lspTarget) {
                const bootCap = Math.max(150, Math.floor(timeoutMs * (hasCliFallback ? 0.45 : 0.6)));
                const initTimeoutMs = Math.max(500, Math.min(timeoutMs, 10_000));
                const client = await raceWithTimeout(
                    ensureWarmAsync(canonicalRoot, normFile?.relFile ?? null, { waitReady: true, initTimeoutMs }),
                    bootCap,
                );

                if (client && !client.exited && client.initialized) {
                    if (normFile) {
                        let text = null;
                        const safeDoc = resolveSafeRepoFile(canonicalRoot, canonicalRoot, normFile.relFile, {
                            allowDot: true,
                            maxBytes: MAX_SOURCE_READ_BYTES,
                        });
                        if (safeDoc) {
                            try {
                                text = readFileSync(safeDoc.realFile, "utf8");
                            } catch {
                                /* ignore */
                            }
                        }

                        const prevSeq = client.getDiagSeq(normFile.absFile);
                        let minVersion = 0;
                        let unchanged = false;
                        if (text !== null) {
                            const entry = findEntryByClient(client);
                            const langForDoc = languageIdForFile(normFile.absFile, lspTarget.id);
                            const opened = entry
                                ? syncEntryDocument(entry, normFile.absFile, text, langForDoc)
                                : client.openOrUpdateDocument(normFile.absFile, text, langForDoc);
                            minVersion = opened.version;
                            unchanged = Boolean(opened.unchanged);
                        }

                        const remainingMs = Math.max(100, timeoutMs - (Date.now() - startedAt));
                        const cliReserveMs = hasCliFallback ? Math.floor(timeoutMs * 0.35) : 0;
                        const diagWaitMs = hasCliFallback
                            ? Math.max(150, Math.min(remainingMs - cliReserveMs, Math.floor(timeoutMs * 0.45)))
                            : remainingMs;
                        const res = await client.waitForDiagnostics(normFile.absFile, {
                            timeoutMs: diagWaitMs,
                            minVersion,
                            sinceSeq: unchanged ? 0 : prevSeq,
                        });

                        const isStaleTimeout = Boolean(
                            res.timedOut && minVersion > 0 && (res.version == null || res.version < minVersion),
                        );
                        if (!res.timedOut) {
                            return {
                                ok: true,
                                source: "lsp",
                                langId: lspTarget.id,
                                diagnostics: relativizeDiagnostics(res.diagnostics, canonicalRoot),
                                warm: true,
                                timedOut: false,
                                elapsedMs: Date.now() - startedAt,
                            };
                        }
                        if (!isStaleTimeout && res.updatedAt > 0) {
                            return {
                                ok: true,
                                source: "lsp",
                                langId: lspTarget.id,
                                diagnostics: relativizeDiagnostics(res.diagnostics, canonicalRoot),
                                warm: true,
                                timedOut: true,
                                elapsedMs: Date.now() - startedAt,
                            };
                        }
                        if (!lspTarget.cliCmd) {
                            return {
                                ok: false,
                                source: "lsp",
                                langId: lspTarget.id,
                                diagnostics: isStaleTimeout
                                    ? []
                                    : relativizeDiagnostics(res.diagnostics, canonicalRoot),
                                warm: true,
                                timedOut: true,
                                ...(isStaleTimeout ? { stale: true } : {}),
                                elapsedMs: Date.now() - startedAt,
                            };
                        }
                    } else {
                        const cached = client.getDiagnostics(null);
                        return {
                            ok: true,
                            source: "lsp",
                            langId: lspTarget.id,
                            diagnostics: relativizeDiagnostics(cached, canonicalRoot),
                            warm: true,
                            partial: true,
                            scope: "open_files",
                            elapsedMs: Date.now() - startedAt,
                        };
                    }
                }
            }
        }

        // 2. Fallback to CLI type-checker
        const cliTarget = targets.find((t) => t.cliCmd != null);
        if (!cliTarget) {
            return {
                ok: false,
                source: "none",
                langId: targets[0]?.id ?? null,
                diagnostics: [],
                warm: false,
                elapsedMs: Date.now() - startedAt,
            };
        }

        const cliArgs = [...cliTarget.cliCmd.args];
        if (
            cliTarget.id === "luau" &&
            cliTarget.cliCmd.command === "luau-lsp" &&
            cliArgs[0] === "analyze" &&
            !cliArgs.slice(1).some((a) => !a.startsWith("-"))
        ) {
            cliArgs.push(normFile ? normFile.relFile : ".");
        }

        const remainingMs = Math.max(250, timeoutMs - (Date.now() - startedAt));
        const proc = await runCliProcess(cliTarget.cliCmd.bin, cliArgs, {
            cwd: canonicalRoot,
            timeoutMs: remainingMs,
        });

        let diagnostics = parseCliDiagnostics(cliTarget.id, proc.stdout, proc.stderr, canonicalRoot);
        if (normFile) {
            const targetRel = normFile.relFile;
            diagnostics = diagnostics.filter((d) => sameRelPath(d.file, targetRel));
        }

        return {
            ok: !proc.error && !proc.timedOut && !proc.truncated,
            source: "cli",
            langId: cliTarget.id,
            diagnostics,
            warm: false,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            ...(proc.truncated ? { truncated: true } : {}),
            elapsedMs: Date.now() - startedAt,
        };
    }

    function getStatus() {
        const now = Date.now();
        const servers = [];
        for (const entry of entries.values()) {
            const allDiags = entry.status === "ready" ? entry.client.getDiagnostics(null) : [];
            servers.push({
                key: entry.key,
                root: entry.root,
                langId: entry.langId,
                configFile: entry.configFile,
                status: entry.status,
                pid: entry.client.pid,
                startedAt: entry.startedAt,
                lastUsedAt: entry.lastUsedAt,
                idleRemainingMs: entry.idleTimer ? Math.max(0, idleTimeoutMs - (now - entry.lastUsedAt)) : null,
                cachedFiles: entry.client.cachedFileCount,
                diagnosticCount: allDiags.length,
            });
        }
        return {
            maxServers: serverLimit,
            idleMs: idleTimeoutMs,
            activeCount: entries.size,
            servers,
        };
    }

    async function shutdownAll() {
        shuttingDownAll = true;
        failedBoots.clear();
        const active = [...entries.values()];
        entries.clear();
        const tasks = [];
        for (const entry of active) {
            clearIdleTimer(entry);
            entry.status = "closed";
            tasks.push(entry.client.shutdown().catch(() => null));
        }
        for (const p of pendingShutdowns) {
            tasks.push(p);
        }
        await Promise.allSettled(tasks);
        shuttingDownAll = false;
    }

    return {
        ensureWarmAsync,
        notifyFileChanged,
        getCachedDiagnostics,
        queryTypeEdges,
        runDiagnostics,
        getStatus,
        shutdownAll,
    };
}
