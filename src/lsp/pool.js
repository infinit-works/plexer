/** Running language servers. Starts one when it is first needed and stops those that are idle. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { tryRealpath } from "../util/fs.js";
import { MAX_SOURCE_READ_BYTES, isOutsideRelativePath, resolveSafeRepoFile } from "../util/spans.js";
import { isSensitivePath } from "../util/paths.js";
import { buildLspChildEnv, canonicalUriKey, createJsonRpcLspClient, filePathToUri } from "./jsonrpc-client.js";
import { killChildProcessTree } from "../util/process.js";
import { diagnosticFingerprint } from "./format.js";
import {
    detectNativeShadowTarget,
    detectRepoLspTargets,
    languageIdForFile,
    normalizeDiagnosticFile,
    parseCliDiagnostics,
} from "./registry.js";

const DEFAULT_MAX_SERVERS = 2;
const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_SHADOW_CHECK_TIMEOUT_MS = 3000;
const MAX_SHADOW_CHECK_TIMEOUT_MS = 5000;
const MAX_SHADOW_CACHE_ENTRIES = 64;
const MAX_SHADOW_BASELINE_ENTRIES = 256;
const MAX_SHADOW_BASELINE_FINGERPRINTS = 4096;
const MAX_CLI_OUTPUT_BYTES = 16 * 1024 * 1024;
const BOOT_FAIL_BACKOFF_MS = 30_000;

const unrefTimer = (t) => {
    if (typeof t?.unref === "function") t.unref();
    return t;
};

function canonicalizeRoot(absRoot) {
    const resolved = resolve(String(absRoot));
    try {
        return realpathSync(resolved);
    } catch {
        return resolved;
    }
}

function normalizeRelPath(canonicalRoot, filePath) {
    if (typeof filePath !== "string") return null;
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

function readRepoText(root, relFile) {
    const safe = resolveSafeRepoFile(root, root, relFile, { allowDot: true, maxBytes: MAX_SOURCE_READ_BYTES });
    if (!safe) return null;
    try {
        return readFileSync(safe.realFile, "utf8");
    } catch {
        return null;
    }
}

const withRelativeFile = ({ uri, ...item }, root) => ({
    ...item,
    file: normalizeDiagnosticFile(item.file || uri, root),
});

const relativizeDiagnostics = (diagnostics, root) => diagnostics.map((d) => withRelativeFile(d, root));

function relativizeLocations(locations, root) {
    const byPosition = new Map();
    for (const loc of locations.map((l) => withRelativeFile(l, root))) {
        const key = `${loc.file}:${loc.line}:${loc.col}`;
        if (!byPosition.has(key)) byPosition.set(key, loc);
    }
    return [...byPosition.values()];
}

/** Collects a stream, but leaves out chunks that would go over the size limit. */
function collectOutput(stream) {
    const chunks = [];
    let bytes = 0;
    const output = { truncated: false, text: () => Buffer.concat(chunks).toString("utf8") };
    stream?.on("data", (chunk) => {
        if (bytes + chunk.length > MAX_CLI_OUTPUT_BYTES) {
            output.truncated = true;
            return;
        }
        bytes += chunk.length;
        chunks.push(chunk);
    });
    return output;
}

function runCliProcess(bin, args, { cwd, timeoutMs, onSpawn = null }) {
    return new Promise((res) => {
        let child;
        try {
            child = spawn(bin, args, {
                cwd,
                env: buildLspChildEnv(bin),
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
                detached: process.platform !== "win32",
            });
        } catch (err) {
            res({ exitCode: -1, stdout: "", stderr: String(err?.message || err), timedOut: false, error: err });
            return;
        }

        const kill = (signal) => killChildProcessTree(child, signal, { detached: true });
        onSpawn?.({ child, kill });
        const onParentExit = () => kill("SIGKILL");
        process.once("exit", onParentExit);

        const stdout = collectOutput(child.stdout);
        const stderr = collectOutput(child.stderr);
        let settled = false;
        let timedOut = false;
        let timer = unrefTimer(
            setTimeout(() => {
                timedOut = true;
                kill("SIGTERM");
                timer = unrefTimer(setTimeout(kill, 300, "SIGKILL"));
            }, timeoutMs),
        );

        const finish = (exitCode, error = null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            process.off("exit", onParentExit);
            killChildProcessTree(child, "SIGKILL", { detached: true, groupOnly: true });
            child.stdout?.destroy();
            child.stderr?.destroy();
            const truncated = stdout.truncated || stderr.truncated;
            res({ exitCode, stdout: stdout.text(), stderr: stderr.text(), timedOut, truncated, error });
        };
        child.once("error", (err) => finish(-1, err));
        child.once("close", (code) => finish(code ?? 0));
    });
}

function buildCliInvocationArgs(target, doc, relatedFiles = null) {
    const { command, args } = target.cliCmd;
    const extra = Array.isArray(relatedFiles) && relatedFiles.length > 0 ? relatedFiles : [];
    const isLuauAnalyze = target.id === "luau" && command === "luau-analyze" && args.every((a) => a.startsWith("-"));
    const isLuauLspAnalyze =
        target.id === "luau" &&
        command === "luau-lsp" &&
        args[0] === "analyze" &&
        args.slice(1).every((a) => a.startsWith("-"));
    if (isLuauAnalyze || isLuauLspAnalyze) return doc?.relFile ? [...args, doc.relFile, ...extra] : [...args, "."];
    const isScopedPyNative =
        doc?.relFile &&
        target.id === "python" &&
        (command === "ty" || command === "pyrefly") &&
        args[0] === "check" &&
        args.slice(1).every((a, idx, arr) => a.startsWith("-") || arr[idx - 1] === "--output-format");
    if (isScopedPyNative) return [...args, doc.relFile, ...extra];
    return args;
}

function matchesAnyRelPath(file, docRel, relatedFiles) {
    if (sameRelPath(file, docRel)) return true;
    if (!relatedFiles?.length) return false;
    return relatedFiles.some((rf) => sameRelPath(file, rf));
}

/**
 * Runs the command line checker of `target` for the whole repo and keeps what belongs to `doc`
 * plus any 1-hop `relatedFiles` (importers/callers) when given.
 */
async function runCliDiagnostics(
    root,
    doc,
    target,
    deadline,
    { minTimeoutMs = 250, onSpawn = null, relatedFiles = null } = {},
) {
    const { bin, command } = target.cliCmd;
    const proc = await runCliProcess(bin, buildCliInvocationArgs(target, doc, relatedFiles), {
        cwd: root,
        timeoutMs: Math.max(minTimeoutMs, deadline - Date.now()),
        onSpawn,
    });
    const diagnostics = parseCliDiagnostics(target.id, proc.stdout, proc.stderr, root, { tool: command });
    const filtered = doc
        ? diagnostics.filter((d) => matchesAnyRelPath(d.file, doc.relFile, relatedFiles))
        : diagnostics;
    return {
        ok: !proc.error && !proc.timedOut && !proc.truncated,
        source: "cli",
        tool: command,
        langId: target.id,
        diagnostics: filtered,
        ...(relatedFiles?.length ? { allDiagnostics: diagnostics } : {}),
        warm: false,
        exitCode: proc.exitCode,
        timedOut: proc.timedOut,
        ...(proc.truncated ? { truncated: true } : {}),
    };
}

function raceWithTimeout(promise, timeoutMs) {
    let timer;
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        new Promise((res) => {
            timer = setTimeout(() => res(null), timeoutMs);
        }),
    ]);
}

const notWarm = (langId = null) => ({ warm: false, langId, queued: false });
const noDiagnostics = (ok, langId = null) => ({ ok, source: "none", langId, diagnostics: [], warm: false });

/** A bounded, lazy auto-detecting warm LSP server pool. */
class LspPool {
    #maxServers;
    #idleMs;
    #specsOverride;
    #shadowTimeoutMs;
    #shadowOnly;
    #entries = new Map(); // `${root}::${langId}` -> entry, least recently used first
    #pendingShutdowns = new Set();
    #failedBoots = new Map(); // `${root}::${langId}` -> timestampMs
    #shadowCache = new Map(); // `${root}::${relFile}` -> { langId, tool, diagnostics, updatedAt, version, seq, relatedFiles, baselineFingerprints }
    #shadowBaselines = new Map(); // `${root}::${relFile}` -> string[] fingerprints
    #shadowRuns = new Map(); // `${root}::${relFile}` -> { version, cancelled, kill }
    #shadowVersions = new Map(); // `${root}::${relFile}` -> number
    #shadowSeq = 0;
    #shuttingDown = false;

    constructor({
        maxServers = DEFAULT_MAX_SERVERS,
        idleMs = DEFAULT_IDLE_MS,
        specsOverride = null,
        shadowCheckTimeoutMs = DEFAULT_SHADOW_CHECK_TIMEOUT_MS,
        shadowOnly = false,
    } = {}) {
        this.#maxServers = Math.max(1, Number.isFinite(maxServers) ? Math.floor(maxServers) : DEFAULT_MAX_SERVERS);
        this.#idleMs = Number.isFinite(idleMs) ? Math.max(0, idleMs) : DEFAULT_IDLE_MS;
        this.#specsOverride = specsOverride;
        const rawShadow = Number(shadowCheckTimeoutMs);
        this.#shadowTimeoutMs =
            Number.isFinite(rawShadow) && rawShadow > 0
                ? Math.max(20, Math.min(rawShadow, MAX_SHADOW_CHECK_TIMEOUT_MS))
                : DEFAULT_SHADOW_CHECK_TIMEOUT_MS;
        this.#shadowOnly = Boolean(shadowOnly);
    }

    #detectTargets(root, filePath) {
        const extraSpecs = this.#specsOverride;
        return detectRepoLspTargets(root, extraSpecs ? { filePath, extraSpecs, replaceSpecs: true } : { filePath });
    }

    #detectShadowTarget(root, filePath) {
        const extraSpecs = this.#specsOverride;
        return detectNativeShadowTarget(root, filePath, extraSpecs ? { extraSpecs, replaceSpecs: true } : {});
    }

    #storeShadowResult(shadowKey, record) {
        this.#shadowCache.delete(shadowKey);
        this.#shadowCache.set(shadowKey, record);
        while (this.#shadowCache.size > MAX_SHADOW_CACHE_ENTRIES) {
            this.#shadowCache.delete(this.#shadowCache.keys().next().value);
        }
    }

    #setShadowBaseline(key, fingerprints) {
        this.#shadowBaselines.delete(key);
        this.#shadowBaselines.set(key, fingerprints.slice(0, MAX_SHADOW_BASELINE_FINGERPRINTS));
        while (this.#shadowBaselines.size > MAX_SHADOW_BASELINE_ENTRIES) {
            this.#shadowBaselines.delete(this.#shadowBaselines.keys().next().value);
        }
    }

    #snapshotBaselinesFor(root, relFiles) {
        if (!relFiles?.length) return null;
        const out = {};
        let count = 0;
        for (const rel of relFiles) {
            const fps = this.#shadowBaselines.get(`${root}::${rel}`);
            if (Array.isArray(fps)) {
                out[rel] = fps;
                count += 1;
            }
        }
        return count > 0 ? out : null;
    }

    #updateShadowBaselines(root, docRel, relatedFiles, allDiagnostics) {
        const byFile = new Map();
        for (const d of allDiagnostics ?? []) {
            if (!d?.file) continue;
            const list = byFile.get(d.file) ?? [];
            list.push(d);
            byFile.set(d.file, list);
        }
        const tracked = [docRel, ...(relatedFiles ?? [])];
        for (const rel of tracked) {
            const fps = (byFile.get(rel) ?? []).map(diagnosticFingerprint);
            this.#setShadowBaseline(`${root}::${rel}`, fps);
        }
    }

    seedShadowBaseline(absRoot, relFile, diagnostics = []) {
        if (!absRoot || !relFile) return;
        const root = canonicalizeRoot(absRoot);
        const doc = normalizeRelPath(root, relFile);
        if (!doc) return;
        const fps = Array.isArray(diagnostics) ? diagnostics.map(diagnosticFingerprint) : [];
        this.#setShadowBaseline(`${root}::${doc.relFile}`, fps);
    }

    #normalizeRelatedFiles(root, docRel, relatedFiles, extensions = null) {
        if (!Array.isArray(relatedFiles) || relatedFiles.length === 0) return [];
        const allowedExts = Array.isArray(extensions) && extensions.length > 0 ? new Set(extensions) : null;
        const out = [];
        const seen = new Set();
        for (const raw of relatedFiles) {
            const norm = normalizeRelPath(root, raw);
            if (!norm || sameRelPath(norm.relFile, docRel) || seen.has(norm.relFile)) continue;
            if (allowedExts && !allowedExts.has(extname(norm.relFile).toLowerCase())) continue;
            if (!existsSync(norm.absFile)) continue;
            seen.add(norm.relFile);
            out.push(norm.relFile);
            if (out.length >= 16) break;
        }
        return out;
    }

    #cancelShadowRun(shadowKey) {
        const prev = this.#shadowRuns.get(shadowKey);
        if (!prev) return;
        prev.cancelled = true;
        this.#shadowRuns.delete(shadowKey);
        try {
            prev.kill?.("SIGTERM");
        } catch {
            /* ignore exited process */
        }
    }

    #clearShadowForFile(shadowKey) {
        this.#cancelShadowRun(shadowKey);
        this.#shadowCache.delete(shadowKey);
    }

    /**
     * Triggers an opportunistic, strictly non-blocking background native type-check (default 1500ms async budget)
     * when a sub-second native checker (`tsgo`, native-Go `tsc`, `ty`, `pyrefly`, `luau-analyze`) is detected.
     * Returns synchronously with `{ scheduled: false }` and 0 spawns when absent.
     */
    scheduleShadowCheck(absRoot, relFile, { timeoutMs = null, relatedFiles = null } = {}) {
        const none = { scheduled: false, queued: false, langId: null, tool: null };
        if (this.#shuttingDown || !absRoot || !relFile || process.env.PLEXER_NO_SHADOW_CHECK === "1") return none;
        const root = canonicalizeRoot(absRoot);
        const doc = normalizeRelPath(root, relFile);
        if (!doc) return none;
        const target = this.#detectShadowTarget(root, doc.relFile);
        if (!target?.cliCmd || target.skipAutoPostEdit) return none;

        const shadowKey = `${root}::${doc.relFile}`;
        const version = (this.#shadowVersions.get(shadowKey) ?? 0) + 1;
        this.#shadowVersions.set(shadowKey, version);
        this.#cancelShadowRun(shadowKey);

        const rawBudget = Number(timeoutMs);
        const budgetMs =
            Number.isFinite(rawBudget) && rawBudget > 0
                ? Math.max(20, Math.min(rawBudget, MAX_SHADOW_CHECK_TIMEOUT_MS))
                : this.#shadowTimeoutMs;
        const supportsCrossFile =
            (target.id === "typescript" && (target.cliCmd.command === "tsgo" || target.cliCmd.command === "tsc")) ||
            (target.id === "python" && (target.cliCmd.command === "ty" || target.cliCmd.command === "pyrefly")) ||
            (target.id === "luau" && target.cliCmd.command === "luau-analyze");
        const normalizedRelated = supportsCrossFile
            ? this.#normalizeRelatedFiles(root, doc.relFile, relatedFiles, target.extensions)
            : [];
        const runState = { version, cancelled: false, kill: null };
        this.#shadowRuns.set(shadowKey, runState);

        setImmediate(() => {
            if (runState.cancelled || this.#shuttingDown || this.#shadowRuns.get(shadowKey) !== runState) return;
            void runCliDiagnostics(root, doc, target, Date.now() + budgetMs, {
                minTimeoutMs: Math.min(20, budgetMs),
                relatedFiles: normalizedRelated.length ? normalizedRelated : null,
                onSpawn: ({ kill }) => {
                    runState.kill = kill;
                    if (runState.cancelled || this.#shuttingDown) kill("SIGTERM");
                },
            })
                .then((res) => {
                    if (this.#shadowRuns.get(shadowKey) === runState) this.#shadowRuns.delete(shadowKey);
                    if (runState.cancelled || this.#shuttingDown || !res?.ok) return;
                    const baselineFingerprints = this.#snapshotBaselinesFor(root, [doc.relFile, ...normalizedRelated]);
                    this.#updateShadowBaselines(
                        root,
                        doc.relFile,
                        normalizedRelated,
                        res.allDiagnostics ?? res.diagnostics,
                    );
                    const seq = ++this.#shadowSeq;
                    this.#storeShadowResult(shadowKey, {
                        warm: true,
                        source: "shadow",
                        tool: target.cliCmd.command,
                        langId: target.id,
                        diagnostics: res.diagnostics,
                        relatedFiles: normalizedRelated,
                        baselineFingerprints,
                        updatedAt: Date.now(),
                        version,
                        seq,
                    });
                })
                .catch(() => {
                    if (this.#shadowRuns.get(shadowKey) === runState) this.#shadowRuns.delete(shadowKey);
                });
        });

        return {
            scheduled: true,
            queued: true,
            langId: target.id,
            tool: target.cliCmd.command,
            version,
        };
    }

    invalidateShadowCache(absRoot = null) {
        if (!absRoot) {
            for (const key of [...this.#shadowRuns.keys()]) this.#cancelShadowRun(key);
            this.#shadowCache.clear();
            this.#shadowBaselines.clear();
            return;
        }
        const prefix = `${canonicalizeRoot(absRoot)}::`;
        for (const key of [...this.#shadowRuns.keys()]) {
            if (key.startsWith(prefix)) this.#cancelShadowRun(key);
        }
        for (const key of [...this.#shadowCache.keys()]) {
            if (key.startsWith(prefix)) this.#shadowCache.delete(key);
        }
        for (const key of [...this.#shadowBaselines.keys()]) {
            if (key.startsWith(prefix)) this.#shadowBaselines.delete(key);
        }
    }

    #findEntry(root, relFile, isUsable = () => true) {
        const ext = relFile ? extname(String(relFile)).toLowerCase() : "";
        for (const entry of this.#entries.values()) {
            if (entry.root !== root || !isUsable(entry)) continue;
            if (!ext || entry.extensions.length === 0 || entry.extensions.includes(ext)) return entry;
        }
        return null;
    }

    #findWarmEntry(root, relFile) {
        return this.#findEntry(root, relFile, (entry) => entry.status === "ready" && !entry.client.exited);
    }

    #touch(entry) {
        entry.lastUsedAt = Date.now();
        this.#entries.delete(entry.key);
        this.#entries.set(entry.key, entry);
        if (entry.status !== "ready" || this.#idleMs === 0) return;
        clearTimeout(entry.idleTimer);
        entry.idleTimer = unrefTimer(setTimeout(() => this.#shutdownEntry(entry), this.#idleMs));
    }

    /** Drops the entry. Returns false if it was already replaced or removed. */
    #forget(entry) {
        if (this.#entries.get(entry.key) !== entry) return false;
        this.#entries.delete(entry.key);
        clearTimeout(entry.idleTimer);
        entry.status = "closed";
        return true;
    }

    #shutdownEntry(entry) {
        if (this.#forget(entry)) this.#shutdownClient(entry.client);
    }

    #shutdownClient(client) {
        const done = client.shutdown().finally(() => this.#pendingShutdowns.delete(done));
        this.#pendingShutdowns.add(done);
    }

    #failedRecently(root, target) {
        return Date.now() - (this.#failedBoots.get(`${root}::${target.id}`) ?? -Infinity) < BOOT_FAIL_BACKOFF_MS;
    }

    #startEntry(root, target, initTimeoutMs) {
        while (this.#entries.size >= this.#maxServers) this.#shutdownEntry(this.#entries.values().next().value);

        const now = Date.now();
        const entry = {
            key: `${root}::${target.id}`,
            root,
            langId: target.id,
            configFile: target.configFile,
            extensions: target.extensions,
            client: createJsonRpcLspClient({
                bin: target.lspCmd.bin,
                args: target.lspCmd.args,
                cwd: root,
                langId: target.id,
                onExit: () => this.#forget(entry),
            }),
            status: "starting",
            startedAt: now,
            lastUsedAt: now,
            idleTimer: null,
            pendingDocs: new Map(), // docKey -> { absFile, text, languageId, save }
            bootPromise: null,
        };
        this.#entries.set(entry.key, entry);
        entry.bootPromise = this.#boot(entry, Math.max(500, Math.min(Number(initTimeoutMs) || 10_000, 15_000)));
        return entry;
    }

    async #boot(entry, timeoutMs) {
        const { key, client, pendingDocs } = entry;
        try {
            await client.initialize(entry.root, { timeoutMs });
        } catch {
            this.#failedBoots.set(key, Date.now());
            this.#shutdownEntry(entry);
            return null;
        }
        if (this.#shuttingDown || this.#entries.get(key) !== entry || client.exited) {
            this.#shutdownClient(client);
            return null;
        }
        entry.status = "ready";
        this.#touch(entry);
        for (const doc of pendingDocs.values()) {
            client.openOrUpdateDocument(doc.absFile, doc.text, doc.languageId);
            if (doc.save) client.saveDocument(doc.absFile, doc.text);
        }
        pendingDocs.clear();
        this.#failedBoots.delete(key);
        return client;
    }

    /**
     * Ensure an LSP server is warming or warm for `absRoot` + `relFile`.
     * Never blocks when `waitReady = false` (returns `null` while cold booting).
     */
    async ensureWarmAsync(absRoot, relFile = null, { waitReady = false, initTimeoutMs } = {}) {
        if (this.#shuttingDown || !absRoot) return null;
        const root = canonicalizeRoot(absRoot);
        if (!existsSync(root)) return null;

        let entry = this.#findEntry(root, relFile);
        if (entry) {
            this.#touch(entry);
        } else {
            const target = this.#detectTargets(root, relFile).find((t) => t.lspCmd);
            if (!target || this.#failedRecently(root, target)) return null;
            entry = this.#startEntry(root, target, initTimeoutMs);
        }
        if (entry.status === "ready") return entry.client;
        return waitReady ? entry.bootPromise : null;
    }

    /**
     * Push `didOpen`/`didChange` to a warm server, or kick off non-blocking background warm
     * and queue the document for immediate delivery once ready.
     * When `autoStartFastOnly: true` (used by PostToolUse hooks), only sub-second native LSPs
     * (`tsgo`, native-Go `tsc`, `ty`, `pyrefly`) auto-boot on edits; heavyweight LSPs still receive
     * `didChange` if already warm, and start on demand via explicit `plexer diag` / `--lsp`.
     */
    notifyFileChanged(absRoot, relFile, text = null, { save = false, autoStartFastOnly = false } = {}) {
        if (this.#shuttingDown || this.#shadowOnly || !absRoot || !relFile) return notWarm();
        const root = canonicalizeRoot(absRoot);
        const doc = normalizeRelPath(root, relFile);
        const content = doc && (text ?? readRepoText(root, doc.relFile));
        if (content == null) return notWarm();

        let entry = this.#findEntry(root, doc.relFile);
        if (!entry) {
            const target = this.#detectTargets(root, doc.relFile).find(
                (t) => t.lspCmd && !t.skipAutoPostEdit && (!autoStartFastOnly || t.isNativeFastLsp),
            );
            if (!target) return notWarm();
            if (this.#failedRecently(root, target)) return notWarm(target.id);
            entry = this.#startEntry(root, target);
        }
        this.#touch(entry);

        const { client, langId, pendingDocs } = entry;
        const languageId = languageIdForFile(doc.absFile, langId);
        if (entry.status === "ready") {
            this.#clearShadowForFile(`${root}::${doc.relFile}`);
            const { version, uri, unchanged } = client.openOrUpdateDocument(doc.absFile, content, languageId);
            if (save) client.saveDocument(doc.absFile, content);
            return { warm: true, langId, version, uri, unchanged, queued: false };
        }

        const docKey = canonicalUriKey(filePathToUri(doc.absFile));
        pendingDocs.set(docKey, {
            absFile: doc.absFile,
            text: String(content),
            languageId,
            save: Boolean(save || pendingDocs.get(docKey)?.save),
        });
        return { warm: false, langId, queued: true };
    }

    /**
     * Instant (<1ms) non-blocking read of cached diagnostics from warm server(s).
     */
    getCachedDiagnostics(absRoot, relFile = null) {
        const cold = { warm: false, langId: null, diagnostics: [] };
        if (!absRoot || (this.#entries.size === 0 && this.#shadowCache.size === 0)) return cold;
        const root = canonicalizeRoot(absRoot);

        if (relFile) {
            const doc = normalizeRelPath(root, relFile);
            if (!doc) return cold;
            const entry = this.#findWarmEntry(root, doc.relFile);
            const shadowRec = this.#shadowCache.get(`${root}::${doc.relFile}`) ?? null;
            if (entry) {
                this.#touch(entry);
                const rec = entry.client.getDiagnostics(doc.absFile);
                const lspUpdatedAt = rec?.updatedAt ?? 0;
                if (!shadowRec || lspUpdatedAt >= shadowRec.updatedAt) {
                    return {
                        warm: true,
                        langId: entry.langId,
                        diagnostics: relativizeDiagnostics(rec?.diagnostics ?? [], root),
                        updatedAt: lspUpdatedAt,
                        version: rec?.version ?? null,
                        seq: rec?.seq ?? 0,
                    };
                }
            }
            if (shadowRec) {
                return {
                    warm: true,
                    source: "shadow",
                    tool: shadowRec.tool,
                    langId: shadowRec.langId,
                    diagnostics: shadowRec.diagnostics,
                    relatedFiles: shadowRec.relatedFiles ?? [],
                    baselineFingerprints: shadowRec.baselineFingerprints ?? null,
                    updatedAt: shadowRec.updatedAt,
                    version: shadowRec.version,
                    seq: shadowRec.seq,
                };
            }
            return cold;
        }

        const warmEntries = [...this.#entries.values()].filter((e) => e.root === root && e.status === "ready");
        if (warmEntries.length === 0) return cold;
        for (const entry of warmEntries) this.#touch(entry);
        return {
            warm: true,
            langId: warmEntries.map((e) => e.langId).join(","),
            diagnostics: warmEntries.flatMap((e) => relativizeDiagnostics(e.client.getDiagnostics(), root)),
        };
    }

    /**
     * Query type-resolved references & implementations from a warm LSP server.
     * Returns `null` immediately without blocking when cold.
     * `line1` is 1-based; `col0` is 0-based.
     */
    async queryTypeEdges(absRoot, relFile, line1, col0 = 0, { timeoutMs = 600 } = {}) {
        if (this.#shuttingDown || !absRoot || !relFile) return null;
        const root = canonicalizeRoot(absRoot);
        const doc = normalizeRelPath(root, relFile);
        const entry = doc && this.#findWarmEntry(root, doc.relFile);
        if (!entry) return null;

        this.#touch(entry);
        const { client, langId } = entry;
        if (!client.hasDocument(doc.absFile)) {
            const text = readRepoText(root, doc.relFile);
            if (text !== null) client.openOrUpdateDocument(doc.absFile, text, languageIdForFile(doc.absFile, langId));
        }

        const line0 = Math.max(0, (Number(line1) || 1) - 1);
        const char0 = Math.max(0, Number(col0) || 0);
        const { referencesProvider, implementationProvider } = client.capabilities;
        const [refs, impls] = await Promise.allSettled([
            referencesProvider === false ? [] : client.references(doc.absFile, line0, char0, { timeoutMs }),
            implementationProvider === false ? [] : client.implementation(doc.absFile, line0, char0, { timeoutMs }),
        ]);
        if (refs.status === "rejected" && impls.status === "rejected") return null;
        return {
            langId,
            references: relativizeLocations(refs.value ?? [], root),
            implementations: relativizeLocations(impls.value ?? [], root),
        };
    }

    /**
     * Run diagnostics for `absRoot` (optionally scoped to `file`).
     * Uses a warm or fast-starting LSP when `preferLsp = true` and falls back to
     * `cliCmd` (`parseCliDiagnostics`) if no LSP is installed or the LSP fails.
     */
    async runDiagnostics(absRoot, { file = null, preferLsp = true, timeoutMs = 15_000, relatedFiles = null } = {}) {
        const startedAt = Date.now();
        const result = await this.#diagnose(absRoot, file, preferLsp, {
            timeoutMs,
            deadline: startedAt + timeoutMs,
            relatedFiles,
        });
        return { ...result, elapsedMs: Date.now() - startedAt };
    }

    async #diagnose(absRoot, file, preferLsp, budget) {
        if (!absRoot) return noDiagnostics(true);
        const root = canonicalizeRoot(absRoot);
        const doc = file ? normalizeRelPath(root, file) : null;
        if (file && !doc) {
            return { ...noDiagnostics(false), error: "Path is outside repository root or sensitive" };
        }
        const targets = this.#detectTargets(root, file);
        if (targets.length === 0) return noDiagnostics(true);

        const lspTarget = targets.find((t) => t.lspCmd);
        const cliTarget = targets.find((t) => t.cliCmd);
        // The LSP only knows the files that were opened, so the CLI is better for the whole repo.
        if (preferLsp && lspTarget && (doc || !cliTarget)) {
            const result = await this.#runLspDiagnostics(root, doc, lspTarget, {
                ...budget,
                hasCliFallback: Boolean(cliTarget),
            });
            if (result) return result;
        }
        if (!cliTarget) return noDiagnostics(false, targets[0].id);
        const normRelated =
            doc && budget.relatedFiles
                ? this.#normalizeRelatedFiles(root, doc.relFile, budget.relatedFiles, cliTarget.extensions)
                : null;
        return runCliDiagnostics(root, doc, cliTarget, budget.deadline, {
            relatedFiles: normRelated?.length ? normRelated : null,
        });
    }

    /** Returns null if the CLI has to answer instead. */
    async #runLspDiagnostics(root, doc, target, { timeoutMs, deadline, hasCliFallback }) {
        const client = await raceWithTimeout(
            this.ensureWarmAsync(root, doc?.relFile, {
                waitReady: true,
                initTimeoutMs: Math.max(500, Math.min(timeoutMs, 10_000)),
            }),
            Math.max(150, Math.floor(timeoutMs * (hasCliFallback ? 0.45 : 0.6))),
        );
        if (!client || client.exited) return null;

        const found = (diagnostics) => ({
            ok: true,
            source: "lsp",
            langId: target.id,
            diagnostics: relativizeDiagnostics(diagnostics, root),
            warm: true,
        });
        if (!doc) return { ...found(client.getDiagnostics()), partial: true, scope: "open_files" };

        const text = readRepoText(root, doc.relFile);
        const prevSeq = client.getDiagSeq(doc.absFile);
        const { version: minVersion = 0, unchanged = false } =
            text === null
                ? {}
                : client.openOrUpdateDocument(doc.absFile, text, languageIdForFile(doc.absFile, target.id));

        const remainingMs = Math.max(100, deadline - Date.now());
        const res = await client.waitForDiagnostics(doc.absFile, {
            timeoutMs: hasCliFallback
                ? Math.max(150, Math.min(remainingMs - Math.floor(timeoutMs * 0.35), Math.floor(timeoutMs * 0.45)))
                : remainingMs,
            minVersion,
            sinceSeq: unchanged ? 0 : prevSeq,
        });
        const isStale = res.timedOut && minVersion > 0 && (res.version == null || res.version < minVersion);
        if (!res.timedOut || (!isStale && res.updatedAt > 0)) {
            return { ...found(res.diagnostics), timedOut: res.timedOut };
        }
        if (target.cliCmd) return null;
        return { ...found([]), ok: false, timedOut: true, ...(isStale ? { stale: true } : {}) };
    }

    getStatus() {
        const now = Date.now();
        return {
            maxServers: this.#maxServers,
            idleMs: this.#idleMs,
            activeCount: this.#entries.size,
            servers: [...this.#entries.values()].map((entry) => ({
                key: entry.key,
                root: entry.root,
                langId: entry.langId,
                configFile: entry.configFile,
                status: entry.status,
                pid: entry.client.pid,
                startedAt: entry.startedAt,
                lastUsedAt: entry.lastUsedAt,
                idleRemainingMs: entry.idleTimer ? Math.max(0, this.#idleMs - (now - entry.lastUsedAt)) : null,
                cachedFiles: entry.client.cachedFileCount,
                diagnosticCount: entry.status === "ready" ? entry.client.getDiagnostics().length : 0,
            })),
        };
    }

    async shutdownAll() {
        this.#shuttingDown = true;
        this.#failedBoots.clear();
        this.invalidateShadowCache();
        for (const entry of this.#entries.values()) this.#shutdownEntry(entry);
        await Promise.all(this.#pendingShutdowns);
        this.#shuttingDown = false;
    }
}

export const createLspPool = (options) => new LspPool(options);
