/**
 * Git diff reader: extracts changed files, statuses, renames, and post/pre-image line ranges.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { git } from "../util/git.js";
export { git };

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MAX_HUNK_LINES = 24;
const MAX_FILE_LINES = 200;

export function refExists(root, ref) {
    return Boolean(ref && !ref.startsWith("-") && git(resolve(root), ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]) !== null);
}

export function resolveBaseRef(root, base) {
    if (!base || base.startsWith("-")) return null;
    return git(resolve(root), ["merge-base", "--end-of-options", base, "HEAD"])?.trim() || base;
}

export function readPreImageFile(root, baseRef, filePath) {
    if (!root || !baseRef || baseRef.startsWith("-") || !filePath || filePath.startsWith("-")) return null;
    const normPath = filePath.replace(/^\/+/, "");
    if (!normPath || normPath.split("/").includes("..")) return null;
    return git(resolve(root), ["show", "--end-of-options", `${baseRef}:./${normPath}`]);
}

export function readPreImageFilesBatch(root, baseRef, filePaths) {
    if (!root || !baseRef || baseRef.startsWith("-") || !Array.isArray(filePaths) || !filePaths.length) return new Map();
    const requested = [], seen = new Set();
    for (const filePath of filePaths) {
        if (!filePath || filePath.startsWith("-") || seen.has(filePath)) continue;
        const normPath = filePath.replace(/^\/+/, "");
        if (!normPath || normPath.split("/").includes("..") || /[\0\r\n]/.test(normPath)) continue;
        seen.add(filePath);
        requested.push({ filePath, spec: `${baseRef}:./${normPath}` });
    }
    if (!requested.length) return new Map();
    const res = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "cat-file", "--batch"], {
        cwd: resolve(root), input: `${requested.map((r) => r.spec).join("\n")}\n`,
        encoding: null, maxBuffer: 64 * 1024 * 1024, timeout: 30_000,
    });
    if (res.error || res.status !== 0 || !Buffer.isBuffer(res.stdout)) return new Map();
    const out = new Map();
    const buf = res.stdout;
    for (let idx = 0, pos = 0; idx < requested.length && pos < buf.length; idx++) {
        const nl = buf.indexOf(0x0a, pos);
        if (nl < 0) break;
        const header = buf.subarray(pos, nl).toString("utf8");
        pos = nl + 1;
        if (header.endsWith(" missing")) continue;
        const parts = header.split(" ");
        const size = Number(parts[2]);
        if (parts.length < 3 || !Number.isFinite(size) || size < 0 || pos + size > buf.length) break;
        if (parts[1] === "blob") out.set(requested[idx].filePath, buf.subarray(pos, pos + size).toString("utf8"));
        pos += size + 1;
    }
    return out;
}

export function changedFiles(root, base) {
    const dir = resolve(root);
    if (base !== undefined) {
        if (!base || base.startsWith("-")) return null;
        const basis = `${base}...HEAD`;
        const files = diffFiles(dir, [basis]);
        return files === null ? null : { basis, baseRef: resolveBaseRef(dir, base), files };
    }
    const working = diffFiles(dir, ["HEAD"]);
    if (working === null) return null;
    if (working.length > 0) return { basis: "working tree vs HEAD", baseRef: "HEAD", files: working };
    const last = diffFiles(dir, ["HEAD~1...HEAD"]);
    return last === null ? { basis: "working tree vs HEAD", baseRef: "HEAD", files: [] } : { basis: "HEAD~1...HEAD", baseRef: "HEAD~1", files: last };
}

function parseRawDiffHeader(out) {
    const files = [];
    let pos = 0;
    while (pos < out.length && out.charCodeAt(pos) === 58) {
        const nl = out.indexOf("\n", pos);
        const line = out.slice(pos, nl >= 0 ? nl : out.length);
        pos = nl >= 0 ? nl + 1 : out.length;
        const tab1 = line.indexOf("\t");
        if (tab1 < 0) return { files: [], patchStart: 0, needsZFallback: true };
        const meta = line.slice(1, tab1);
        const code = meta.slice(meta.lastIndexOf(" ") + 1);
        const rest = line.slice(tab1 + 1);
        if (code.startsWith("R") || code.startsWith("C")) {
            const tab2 = rest.indexOf("\t");
            if (tab2 < 0) return { files: [], patchStart: 0, needsZFallback: true };
            const oldPath = rest.slice(0, tab2), path = rest.slice(tab2 + 1);
            if (oldPath.startsWith('"') || path.startsWith('"')) return { files: [], patchStart: 0, needsZFallback: true };
            files.push({ path, status: "renamed", oldPath, ranges: [], oldRanges: [], hunks: [] });
        } else {
            if (rest.startsWith('"')) return { files: [], patchStart: 0, needsZFallback: true };
            files.push({ path: rest, status: code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified", ranges: [], oldRanges: [], hunks: [] });
        }
    }
    return { files, patchStart: pos, needsZFallback: false };
}

function diffFiles(dir, range) {
    const combined = git(dir, [
        "diff", "--relative", "--raw", "-p", "--unified=0", "--no-color",
        "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/",
        "--find-renames", "--end-of-options", ...range, "--",
    ]);
    if (combined === null) return null;
    if (!combined.length) return [];
    const parsed = parseRawDiffHeader(combined);
    if (!parsed.needsZFallback) {
        if (parsed.files.length && parsed.patchStart < combined.length) applyHunks(parsed.files, combined.slice(parsed.patchStart));
        return parsed.files;
    }
    const status = git(dir, ["diff", "--relative", "--no-ext-diff", "--no-textconv", "--name-status", "--find-renames", "-z", "--end-of-options", ...range, "--"]);
    if (status === null) return null;
    const fields = status.split("\0").filter(Boolean);
    const files = [];
    for (let i = 0; i < fields.length;) {
        const code = fields[i++];
        if (code.startsWith("R") || code.startsWith("C")) {
            const oldPath = fields[i++], path = fields[i++];
            if (path === undefined) break;
            files.push({ path, status: "renamed", oldPath, ranges: [], oldRanges: [], hunks: [] });
        } else {
            const path = fields[i++];
            if (path === undefined) break;
            files.push({ path, status: code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified", ranges: [], oldRanges: [], hunks: [] });
        }
    }
    if (files.length) applyHunks(files, combined);
    return files;
}

const stripPrefix = (raw) => raw.split("\t")[0].replace(/^"(.*)"$/, "$1").replace(/^[abciwo]\//, "");

export function applyHunks(files, patch) {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const byOldPath = new Map(files.map((f) => [f.oldPath ?? f.path, f]));
    let current, prevMinusPath, hunk, next = 0, kept = 0;
    for (const line of patch.split("\n")) {
        if (line.startsWith("diff --git ")) {
            current = prevMinusPath = hunk = undefined;
        } else if (!hunk && line.startsWith("--- ")) {
            const raw = line.slice(4);
            prevMinusPath = raw === "/dev/null" ? undefined : stripPrefix(raw);
        } else if (!hunk && line.startsWith("+++ ")) {
            const raw = line.slice(4);
            current = raw === "/dev/null" ? (prevMinusPath ? byOldPath.get(prevMinusPath) : undefined) : byPath.get(stripPrefix(raw));
            hunk = undefined; kept = 0;
        } else if (line.startsWith("@@") && current) {
            const m = HUNK_RE.exec(line);
            if (!m) continue;
            const oldStart = Number(m[1]), oldCount = m[2] === undefined ? 1 : Number(m[2]);
            const start = Number(m[3]), count = m[4] === undefined ? 1 : Number(m[4]);
            const range = count === 0 ? { start: Math.max(1, start), end: Math.max(1, start) } : { start, end: start + count - 1 };
            if (count === 0) {
                Object.defineProperty(range, "pureDeletion", { value: true, enumerable: false, configurable: true });
                Object.defineProperty(range, "rawStart", { value: start, enumerable: false, configurable: true });
            }
            if (oldCount > 0) (current.oldRanges ??= []).push({ start: oldStart, end: oldStart + oldCount - 1 });
            hunk = { ...range, lines: [], dropped: 0 };
            if (current.status !== "deleted") current.ranges.push(range);
            current.hunks.push(hunk);
            next = start;
        } else if (hunk && (line.startsWith("+") || line.startsWith("-"))) {
            const sign = line[0];
            const entry = { n: sign === "+" ? next++ : null, sign, text: line.slice(1) };
            if (kept < MAX_FILE_LINES && hunk.lines.length < MAX_HUNK_LINES) { hunk.lines.push(entry); kept++; }
            else hunk.dropped++;
        }
    }
}
