/**
 * Git diff reader: extracts changed files, statuses, renames, and post/pre-image line ranges.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { git } from "../util/git.js";

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MAX_HUNK_LINES = 24;
const MAX_FILE_LINES = 200;
const BATCH_CHUNK_SIZE = 128;
const INVALID_REF_RE = /[\0\r\n]/;

function isSafeGitRef(ref) {
    return Boolean(ref && typeof ref === "string" && !ref.startsWith("-") && !INVALID_REF_RE.test(ref));
}

function normalizeSafeGitPath(filePath) {
    if (!filePath || typeof filePath !== "string" || filePath.startsWith("-") || INVALID_REF_RE.test(filePath))
        return null;
    const normPath = filePath.replace(/^\/+/, "");
    if (!normPath || normPath.split(/[\\/]+/).includes("..")) return null;
    return normPath;
}

function unescapeGitQuotedPath(raw) {
    const s = String(raw ?? "");
    if (!s.startsWith('"') || !s.endsWith('"') || s.length < 2) return s;
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
        if (inner[i] !== "\\" || i + 1 >= inner.length) {
            bytes.push(...Buffer.from(inner[i], "utf8"));
            continue;
        }
        const next = inner[++i];
        if (/[0-7]/.test(next) && i + 2 < inner.length && /[0-7]{2}/.test(inner.slice(i + 1, i + 3))) {
            bytes.push(parseInt(inner.slice(i, i + 3), 8));
            i += 2;
        } else {
            const map = { n: 10, r: 13, t: 9, b: 8, f: 12, v: 11, a: 7, "\\": 92, '"': 34 };
            bytes.push(map[next] ?? next.charCodeAt(0));
        }
    }
    return Buffer.from(bytes).toString("utf8");
}

function statusFromCode(code) {
    if (code.startsWith("R")) return "renamed";
    if (code.startsWith("C")) return "copied";
    if (code.startsWith("A")) return "added";
    if (code.startsWith("D")) return "deleted";
    if (code.startsWith("T")) return "typechange";
    if (code.startsWith("U")) return "unmerged";
    return "modified";
}

export function refExists(root, ref) {
    return Boolean(
        isSafeGitRef(ref) &&
            git(resolve(root), ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]) !== null,
    );
}

export function resolveBaseRef(root, base) {
    if (!isSafeGitRef(base)) return null;
    return git(resolve(root), ["merge-base", "--end-of-options", base, "HEAD"])?.trim() || base;
}

export function readPreImageFile(root, baseRef, filePath) {
    if (!root || !isSafeGitRef(baseRef)) return null;
    const normPath = normalizeSafeGitPath(filePath);
    if (!normPath) return null;
    return git(resolve(root), ["show", "--end-of-options", `${baseRef}:./${normPath}`]);
}

/**
 * The ids of all files below a folder in a commit. Git finds one path by reading its folders again, which takes seconds
 * for thousands of paths.
 */
function blobIds(cwd, ref) {
    const { status, stdout } = spawnSync("git", ["ls-tree", "-r", "-z", ref], {
        cwd,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        timeout: 30_000,
    });
    if (status !== 0) return null;
    const entries = stdout.matchAll(/\d+ blob ([0-9a-f]+)\t([^\0]+)\0/g);
    return new Map(entries.map(([, id, path]) => [path, id]));
}

export function readPreImageFilesBatch(root, baseRef, filePaths) {
    if (!root || !isSafeGitRef(baseRef) || !Array.isArray(filePaths) || !filePaths.length) return new Map();
    const requested = [],
        seen = new Set();
    for (const filePath of filePaths) {
        if (!filePath || seen.has(filePath)) continue;
        const normPath = normalizeSafeGitPath(filePath);
        if (!normPath) continue;
        seen.add(filePath);
        requested.push({ filePath, normPath, spec: `${baseRef}:./${normPath}` });
    }
    if (!requested.length) return new Map();
    const absRoot = resolve(root);
    const out = new Map();
    // Inside Linux seccomp sandboxes, libuv AF_UNIX stdin socketpairs can stall `git cat-file --batch`
    // waiting for EOF. For small working-tree diffs (<= 8 files), `git cat-file blob` avoids stdin entirely.
    if (requested.length <= 8) {
        const deadline = Date.now() + 10_000;
        for (const r of requested) {
            const rem = deadline - Date.now();
            if (rem <= 50) break;
            const res = spawnSync(
                "git",
                ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "cat-file", "blob", r.spec],
                {
                    cwd: absRoot,
                    stdio: ["ignore", "pipe", "pipe"],
                    encoding: null,
                    maxBuffer: 64 * 1024 * 1024,
                    timeout: rem,
                },
            );
            if (!res.error && res.status === 0 && Buffer.isBuffer(res.stdout)) {
                out.set(r.filePath, res.stdout.toString("utf8"));
            }
        }
        return out;
    }
    const ids = blobIds(absRoot, baseRef),
        wanted = ids
            ? requested.flatMap(({ filePath, normPath }) =>
                  ids.has(normPath) ? { filePath, spec: ids.get(normPath) } : [],
              )
            : requested;
    for (let start = 0; start < wanted.length; start += BATCH_CHUNK_SIZE) {
        const chunk = wanted.slice(start, start + BATCH_CHUNK_SIZE);
        const res =
            process.platform !== "win32"
                ? spawnSync(
                      "bash",
                      [
                          "-c",
                          'printf "%s\\n" "$@" | git -c core.fsmonitor=false -c core.quotePath=false cat-file --batch',
                          "--",
                          ...chunk.map((r) => r.spec),
                      ],
                      {
                          cwd: absRoot,
                          stdio: ["ignore", "pipe", "pipe"],
                          encoding: null,
                          maxBuffer: 64 * 1024 * 1024,
                          timeout: 30_000,
                      },
                  )
                : spawnSync(
                      "git",
                      ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "cat-file", "--batch"],
                      {
                          cwd: absRoot,
                          input: `${chunk.map((r) => r.spec).join("\n")}\n`,
                          encoding: null,
                          maxBuffer: 64 * 1024 * 1024,
                          timeout: 30_000,
                      },
                  );
        if (res.error || res.status !== 0 || !Buffer.isBuffer(res.stdout)) continue;
        const buf = res.stdout;
        for (let idx = 0, pos = 0; idx < chunk.length && pos < buf.length; idx++) {
            const nl = buf.indexOf(0x0a, pos);
            if (nl < 0) break;
            const header = buf.subarray(pos, nl).toString("utf8");
            pos = nl + 1;
            if (header.endsWith(" missing") || header.endsWith(" ambiguous") || header.endsWith(" excluded")) continue;
            const parts = header.split(" ");
            const size = Number(parts[2]);
            if (parts.length < 3 || !Number.isFinite(size) || size < 0 || pos + size > buf.length) break;
            if (parts[1] === "blob") out.set(chunk[idx].filePath, buf.subarray(pos, pos + size).toString("utf8"));
            pos += size + 1;
        }
    }
    return out;
}

export function changedFiles(root, base) {
    const dir = resolve(root);
    if (base !== undefined) {
        if (!isSafeGitRef(base)) return null;
        const basis = `${base}...HEAD`;
        const files = diffFiles(dir, [basis]);
        return files === null ? null : { basis, baseRef: resolveBaseRef(dir, base), files };
    }
    const working = diffFiles(dir, ["HEAD"]);
    if (working === null) return null;
    if (working.length > 0) return { basis: "working tree vs HEAD", baseRef: "HEAD", files: working };
    const last = diffFiles(dir, ["HEAD~1...HEAD"]);
    return last === null
        ? { basis: "working tree vs HEAD", baseRef: "HEAD", files: [] }
        : { basis: "HEAD~1...HEAD", baseRef: "HEAD~1", files: last };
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
            const oldPath = rest.slice(0, tab2),
                path = rest.slice(tab2 + 1);
            if (oldPath.startsWith('"') || path.startsWith('"'))
                return { files: [], patchStart: 0, needsZFallback: true };
            files.push({ path, status: statusFromCode(code), oldPath, ranges: [], oldRanges: [], hunks: [] });
        } else {
            if (rest.startsWith('"')) return { files: [], patchStart: 0, needsZFallback: true };
            files.push({ path: rest, status: statusFromCode(code), ranges: [], oldRanges: [], hunks: [] });
        }
    }
    return { files, patchStart: pos, needsZFallback: false };
}

function diffFiles(dir, range) {
    const combined = git(dir, [
        "diff",
        "--relative",
        "--raw",
        "-p",
        "--unified=0",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--find-renames",
        "--end-of-options",
        ...range,
        "--",
    ]);
    if (combined === null) return null;
    if (!combined.length) return [];
    const parsed = parseRawDiffHeader(combined);
    if (!parsed.needsZFallback) {
        if (parsed.files.length && parsed.patchStart < combined.length)
            applyHunks(parsed.files, combined.slice(parsed.patchStart));
        return parsed.files;
    }
    const status = git(dir, [
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--name-status",
        "--find-renames",
        "-z",
        "--end-of-options",
        ...range,
        "--",
    ]);
    if (status === null) return null;
    const fields = status.split("\0").filter(Boolean);
    const files = [];
    for (let i = 0; i < fields.length; ) {
        const code = fields[i++];
        if (code.startsWith("R") || code.startsWith("C")) {
            const oldPath = fields[i++],
                path = fields[i++];
            if (path === undefined) break;
            files.push({ path, status: statusFromCode(code), oldPath, ranges: [], oldRanges: [], hunks: [] });
        } else {
            const path = fields[i++];
            if (path === undefined) break;
            files.push({ path, status: statusFromCode(code), ranges: [], oldRanges: [], hunks: [] });
        }
    }
    if (files.length) applyHunks(files, combined);
    return files;
}

const stripPrefix = (raw) => unescapeGitQuotedPath(raw.split("\t")[0]).replace(/^[abciwo]\//, "");

export function applyHunks(files, patch) {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const byOldPath = new Map();
    for (const f of files) {
        const key = f.oldPath ?? f.path;
        if (f.status === "deleted" || f.status === "renamed" || !byOldPath.has(key)) byOldPath.set(key, f);
    }
    let current,
        prevMinusPath,
        hunk,
        next = 0,
        kept = 0;
    for (const line of patch.split("\n")) {
        if (line.startsWith("diff --git ")) {
            current = prevMinusPath = hunk = undefined;
        } else if (!hunk && line.startsWith("--- ")) {
            const raw = line.slice(4);
            prevMinusPath = raw === "/dev/null" ? undefined : stripPrefix(raw);
        } else if (!hunk && line.startsWith("+++ ")) {
            const raw = line.slice(4);
            current =
                raw === "/dev/null"
                    ? prevMinusPath
                        ? byOldPath.get(prevMinusPath)
                        : undefined
                    : byPath.get(stripPrefix(raw));
            hunk = undefined;
            kept = 0;
        } else if (line.startsWith("@@") && current) {
            const m = HUNK_RE.exec(line);
            if (!m) continue;
            const oldStart = Number(m[1]),
                oldCount = m[2] === undefined ? 1 : Number(m[2]);
            const start = Number(m[3]),
                count = m[4] === undefined ? 1 : Number(m[4]);
            const range =
                count === 0
                    ? { start: Math.max(1, start), end: Math.max(1, start) }
                    : { start, end: start + count - 1 };
            if (count === 0) {
                Object.defineProperty(range, "pureDeletion", { value: true, enumerable: false, configurable: true });
                Object.defineProperty(range, "rawStart", { value: start, enumerable: false, configurable: true });
            }
            if (oldCount > 0) (current.oldRanges ??= []).push({ start: oldStart, end: oldStart + oldCount - 1 });
            hunk = { ...range, lines: [], dropped: 0, droppedAdded: 0, droppedDeleted: 0 };
            if (current.status !== "deleted") current.ranges.push(range);
            current.hunks.push(hunk);
            next = start;
        } else if (hunk && (line.startsWith("+") || line.startsWith("-"))) {
            const sign = line[0];
            const cleanText = line.endsWith("\r") ? line.slice(1, -1) : line.slice(1);
            const entry = { n: sign === "+" ? next++ : null, sign, text: cleanText };
            if (kept < MAX_FILE_LINES && hunk.lines.length < MAX_HUNK_LINES) {
                hunk.lines.push(entry);
                kept++;
            } else {
                hunk.dropped++;
                if (sign === "+") hunk.droppedAdded++;
                else hunk.droppedDeleted++;
            }
        }
    }
}
